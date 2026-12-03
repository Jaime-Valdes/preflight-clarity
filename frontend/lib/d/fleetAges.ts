import type { Aircraft } from "@preflight/shared/types";

/*
 * Fleet ages as the airlines themselves publish them (docs/REAL_DATA.md, "Status: what D shows near
 * departure"): each airline's annual report to the SEC (Form 10-K, Item 2 "Properties") lists its
 * mainline fleet by type with the average age at year end. Version D shows that figure for the
 * scheduled type; where an airline publishes none (regional operators, airlines abroad) or the type is
 * not in its table, D shows no age rather than the generator's.
 *
 * Matching: the schedule's own name for the type when the catalogue only has a similar one
 * (aircraft.listedAs, e.g. "Boeing 717-200"), else the catalogue type (aircraft.fullName).
 */

export interface FleetAgeRow {
  /** Matched against "listedAs ?? fullName" (case-insensitive). The first row that matches wins. */
  match: RegExp;
  /** The type, in the page's words (the 10-K's own name is in the comment above each table). */
  type: string;
  /** Aircraft of this type in the airline's mainline fleet at year end. */
  count: number;
  /** Their average age in years at year end. */
  avgYears: number;
}

export interface FleetAgeTable {
  /** "Delta Air Lines 10-K for 2025" */
  source: string;
  /** "December 31, 2025" */
  asOf: string;
  /** The filing on SEC EDGAR. */
  url: string;
  rows: readonly FleetAgeRow[];
}

const ALASKA_AIR_GROUP: FleetAgeTable = {
  source: "Alaska Air Group 10-K for 2025",
  asOf: "December 31, 2025",
  url: "https://www.sec.gov/Archives/edgar/data/766421/000076642126000010/alk-20251231.htm",
  rows: [
    // The 10-K's own names (passenger aircraft): A321-200neo, A330-200, B717-200, B737-700, B737-800, B737-900ER,
    // B737-8, B737-9, B787-9, E175 (regional).
    { match: /\bA ?321 ?neo|\bA ?321[- ]?2\d\dN/i, type: "A321neo", count: 18, avgYears: 7.0 },
    { match: /\bA ?330[- ]?200(?!\d)/i, type: "A330-200", count: 24, avgYears: 12.5 },
    { match: /\b717(?!\d)/i, type: "717", count: 19, avgYears: 23.7 },
    { match: /\bMAX ?9(?!\d)/i, type: "737 MAX 9", count: 80, avgYears: 2.8 },
    { match: /\bMAX ?8(?!\d)/i, type: "737 MAX 8", count: 14, avgYears: 0.8 },
    { match: /\b737[- ]?900(?!\d)/i, type: "737-900ER", count: 79, avgYears: 9.9 },
    { match: /\b737[- ]?800(?!\d)/i, type: "737-800", count: 59, avgYears: 17.7 },
    { match: /\b737[- ]?700(?!\d)/i, type: "737-700", count: 11, avgYears: 25.7 },
    { match: /\b787[- ]?9(?!\d)/i, type: "787-9", count: 5, avgYears: 1.0 },
    { match: /\bE ?175(?!\d)|\bE75/i, type: "E175", count: 89, avgYears: 6.6 },
  ],
};

/** By operating carrier (IATA). */
export const FLEET_AGES: Readonly<Record<string, FleetAgeTable>> = {
  DL: {
    source: "Delta Air Lines 10-K for 2025",
    asOf: "December 31, 2025",
    url: "https://www.sec.gov/Archives/edgar/data/27904/000002790426000013/dal-20251231.htm",
    rows: [
      // The 10-K's own names: A220-100, A220-300, A319-100, A321-200neo, A321-200, A320-200, A330-900neo, A330-200,
      // A330-300, A350-900, B-717-200, B-737-900ER, B-737-800, B-757-300, B-757-200, B-767-400ER, B-767-300ER.
      { match: /\bA ?220[- ]?100(?!\d)|\bBCS1\b|\bCS100\b/i, type: "A220-100", count: 45, avgYears: 6.0 },
      { match: /\bA ?220(?!\d)/i, type: "A220-300", count: 36, avgYears: 2.7 },
      { match: /\bA ?319(?!\d)/i, type: "A319", count: 57, avgYears: 23.8 },
      { match: /\bA ?321 ?neo|\bA ?321[- ]?2\d\dN/i, type: "A321neo", count: 87, avgYears: 2.0 },
      { match: /\bA ?321(?!\d)/i, type: "A321", count: 127, avgYears: 7.0 },
      { match: /\bA ?320(?!\d)(?! ?neo)/i, type: "A320", count: 46, avgYears: 29.0 },
      { match: /\bA ?330[- ]?900|\bA ?330 ?neo/i, type: "A330-900neo", count: 39, avgYears: 3.0 },
      { match: /\bA ?330[- ]?200(?!\d)/i, type: "A330-200", count: 11, avgYears: 20.8 },
      { match: /\bA ?330[- ]?300(?!\d)/i, type: "A330-300", count: 31, avgYears: 16.9 },
      { match: /\bA ?350[- ]?900(?!\d)/i, type: "A350-900", count: 40, avgYears: 5.3 },
      { match: /\b717(?!\d)/i, type: "717", count: 80, avgYears: 24.3 },
      { match: /\b737[- ]?900(?!\d)/i, type: "737-900ER", count: 163, avgYears: 10.0 },
      { match: /\b737[- ]?800(?!\d)/i, type: "737-800", count: 77, avgYears: 24.3 },
      { match: /\b757[- ]?300(?!\d)/i, type: "757-300", count: 16, avgYears: 22.9 },
      { match: /\b757(?!\d)/i, type: "757-200", count: 76, avgYears: 27.1 },
      { match: /\b767[- ]?400(?!\d)/i, type: "767-400ER", count: 21, avgYears: 25.0 },
      { match: /\b767(?!\d)/i, type: "767-300ER", count: 37, avgYears: 29.0 },
    ],
  },
  UA: {
    source: "United Airlines 10-K for 2025",
    asOf: "December 31, 2025",
    url: "https://www.sec.gov/Archives/edgar/data/100517/000010051726000023/ual-20251231.htm",
    rows: [
      // The 10-K's own names: 777-300ER, 777-200ER, 777-200, 787-10, 787-9, 787-8, 767-400ER, 767-300ER, 757-300,
      // 757-200, 737 MAX 9, 737 MAX 8, 737-900ER, 737-900, 737-800, 737-700, A321neo, A320-200, A319-100.
      // Schedules name the 737-900 and -900ER (B739), and the 777-200 and -200ER (B772), by one code: the ER figure stands for both.
      { match: /\b777[- ]?300(?!\d)/i, type: "777-300ER", count: 22, avgYears: 8.0 },
      { match: /\b777[- ]?200(?!\d)/i, type: "777-200ER", count: 55, avgYears: 25.8 },
      { match: /\b787[- ]?10(?!\d)/i, type: "787-10", count: 21, avgYears: 5.2 },
      { match: /\b787[- ]?9(?!\d)/i, type: "787-9", count: 48, avgYears: 6.7 },
      { match: /\b787[- ]?8(?!\d)/i, type: "787-8", count: 12, avgYears: 12.5 },
      { match: /\b767[- ]?400(?!\d)/i, type: "767-400ER", count: 16, avgYears: 24.3 },
      { match: /\b767(?!\d)/i, type: "767-300ER", count: 37, avgYears: 29.8 },
      { match: /\b757[- ]?300(?!\d)/i, type: "757-300", count: 21, avgYears: 23.3 },
      { match: /\b757(?!\d)/i, type: "757-200", count: 40, avgYears: 28.9 },
      { match: /\bMAX ?9(?!\d)/i, type: "737 MAX 9", count: 120, avgYears: 2.9 },
      { match: /\bMAX ?8(?!\d)/i, type: "737 MAX 8", count: 123, avgYears: 2.4 },
      { match: /\b737[- ]?900(?!\d)/i, type: "737-900ER", count: 136, avgYears: 13.0 },
      { match: /\b737[- ]?800(?!\d)/i, type: "737-800", count: 141, avgYears: 21.8 },
      { match: /\b737[- ]?700(?!\d)/i, type: "737-700", count: 40, avgYears: 26.8 },
      { match: /\bA ?321 ?neo|\bA ?321[- ]?2\d\dN/i, type: "A321neo", count: 59, avgYears: 0.9 },
      { match: /\bA ?320(?!\d)(?! ?neo)/i, type: "A320", count: 68, avgYears: 25.7 },
      { match: /\bA ?319(?!\d)/i, type: "A319", count: 76, avgYears: 23.9 },
    ],
  },
  B6: {
    source: "JetBlue Airways 10-K for 2025",
    asOf: "December 31, 2025",
    url: "https://www.sec.gov/Archives/edgar/data/1158463/000115846326000007/jblu-20251231.htm",
    rows: [
      // The 10-K gives whole years, by cabin version: Airbus A220 (59, 2); A320 (10, 25) and A320 Restyled (119, 20);
      // A321 (28, 10) and A321 with Mint (35, 9); A321neo (16, 6), A321neo with Mint (10, 3) and A321neoLR with Mint
      // (11, 3). One schedule code covers each type's versions, so a type's versions are combined here, weighted by
      // count and kept to whole years: A320 129 at 20.4 → 20; A321 63 at 9.4 → 9; A321neo 37 at 4.3 → 4.
      { match: /\bA ?220(?!\d)/i, type: "A220", count: 59, avgYears: 2 },
      { match: /\bA ?321 ?neo|\bA ?321[- ]?2\d\dN|\bA ?321 ?X?LR/i, type: "A321neo", count: 37, avgYears: 4 },
      { match: /\bA ?321(?!\d)/i, type: "A321", count: 63, avgYears: 9 },
      { match: /\bA ?320(?!\d)(?! ?neo)/i, type: "A320", count: 129, avgYears: 20 },
    ],
  },
  WN: {
    source: "Southwest Airlines 10-K for 2025",
    asOf: "December 31, 2025",
    url: "https://www.sec.gov/Archives/edgar/data/92380/000009238026000004/luv-20251231.htm",
    rows: [
      // The 10-K's own names, whole years: 737-700 (305, 20), 737-800 (198, 10), 737-8 (300, 3).
      { match: /\bMAX ?8(?!\d)/i, type: "737 MAX 8", count: 300, avgYears: 3 },
      { match: /\b737[- ]?800(?!\d)/i, type: "737-800", count: 198, avgYears: 10 },
      { match: /\b737[- ]?700(?!\d)/i, type: "737-700", count: 305, avgYears: 20 },
    ],
  },
  // Alaska Air Group's table covers Alaska and Hawaiian together (one operating certificate since October 2025),
  // and the regional E175s Horizon and a partner fly for Alaska.
  AS: ALASKA_AIR_GROUP,
  HA: ALASKA_AIR_GROUP,
  QX: ALASKA_AIR_GROUP,
};

export interface FleetAge {
  type: string;
  count: number;
  avgYears: number;
  source: string;
  asOf: string;
  url: string;
}

/** The airline's published average age for the scheduled type, or null when it publishes none for it. */
export function fleetAgeFor(airlineCode: string, aircraft: Pick<Aircraft, "fullName" | "listedAs">): FleetAge | null {
  const table = FLEET_AGES[airlineCode];
  if (!table) return null;
  const text = aircraft.listedAs ?? aircraft.fullName;
  const row = table.rows.find((r) => r.match.test(text));
  return row ? { type: row.type, count: row.count, avgYears: row.avgYears, source: table.source, asOf: table.asOf, url: table.url } : null;
}
