/*
 * What travellers paid on each nonstop route (docs/REAL_DATA.md, "Status: fares"): the US DOT's Origin and
 * Destination Survey, market file (BTS DB1C, monthly; a 40% sample of domestic tickets, one row per passenger and
 * one-way market, a round trip's amount split between its two markets), counted into $5 histograms per directional
 * route between catalogue airports, purchase window and month of travel, and summed into the table's percentiles
 * (shared/src/fares.ts).
 *
 * FareCounter is pure (lines in, table out); the download and the unzip are in build.ts.
 */
import { FARE_ROW_LENGTH, FARE_WINDOWS, MIN_FARE, MIN_TICKETS, fareCellIndex, type FareCell, type FareTable, type FareWindow } from "@preflight/shared/fares";

/** Histogram bins: $5 wide up to MAX_FARE; anything above goes in the last bin (percentiles there read as MAX_FARE). */
const BIN = 5;
/** A one-way market above this is not a fare the page needs to place exactly (first class across the country, errors). */
export const MAX_FARE = 2500;
const BINS = MAX_FARE / BIN + 1;

/** BTS's purchase-window codes → FareWindow ("21UP" appears a few thousand times a month: the same window, misspelt). */
const WINDOW: Readonly<Record<string, FareWindow>> = { "21AP": 0, "21UP": 0, "2290": 1, "91UP": 2 };

const REQUIRED = ["Origin", "Dest", "Nonstop", "SchFlYear", "SchFlMonth", "Passengers", "MktAmount", "PurchaseWindowGroup"] as const;

export interface CountStats {
  rows: number;
  /** Rows counted: nonstop, both airports in the catalogue, a fare in [MIN_FARE, ∞), a known window, travel in the period. */
  counted: number;
  award: number;
  outside: number;
}

export class FareCounter {
  private readonly hist = new Map<string, Uint32Array>();
  private index: Record<(typeof REQUIRED)[number], number> | null = null;
  readonly stats: CountStats = { rows: 0, counted: 0, award: 0, outside: 0 };

  /**
   * @param airports the catalogue's US airport codes
   * @param from first month of travel counted, "YYYY-MM"
   * @param to last month of travel counted, "YYYY-MM"
   */
  constructor(
    private readonly airports: ReadonlySet<string>,
    readonly from: string,
    readonly to: string,
  ) {}

  /** The header line of a file (each file has one; the columns are found by name). */
  header(line: string): void {
    const cols = line.trim().split(",");
    const index = {} as Record<(typeof REQUIRED)[number], number>;
    for (const name of REQUIRED) {
      const i = cols.indexOf(name);
      if (i < 0) throw new Error(`DB1C market file: no ${name} column`);
      index[name] = i;
    }
    this.index = index;
  }

  /** One data line. */
  add(line: string): void {
    const ix = this.index;
    if (!ix) throw new Error("DB1C market file: a data line before the header");
    this.stats.rows++;
    const c = line.split(",");
    if (c[ix.Nonstop] !== "1") return;
    const origin = c[ix.Origin];
    const dest = c[ix.Dest];
    if (!origin || !dest || !this.airports.has(origin) || !this.airports.has(dest)) return;
    const window = WINDOW[c[ix.PurchaseWindowGroup] ?? ""];
    if (window === undefined) return;
    const month = Number(c[ix.SchFlMonth]);
    const travel = `${c[ix.SchFlYear]}-${String(month).padStart(2, "0")}`;
    if (!(month >= 1 && month <= 12) || travel < this.from || travel > this.to) {
      this.stats.outside++;
      return;
    }
    const amount = Number(c[ix.MktAmount]);
    if (!Number.isFinite(amount)) return;
    if (amount < MIN_FARE) {
      this.stats.award++;
      return;
    }
    const passengers = Math.max(1, Math.round(Number(c[ix.Passengers]) || 1));
    const key = `${origin}-${dest}|${month}|${window}`;
    let h = this.hist.get(key);
    if (!h) this.hist.set(key, (h = new Uint32Array(BINS)));
    h[Math.min(BINS - 1, Math.floor(amount / BIN))] += passengers;
    this.stats.counted += passengers;
  }

  /** The table: every route with a cell of MIN_TICKETS or more, those cells filled (thinner ones are 0: never shown). */
  table(): FareTable {
    const byRoute = new Map<string, Map<number, Uint32Array>>();
    for (const [key, h] of this.hist) {
      const [route, m, w] = key.split("|") as [string, string, string];
      const month = Number(m);
      const window = Number(w) as FareWindow;
      let cells = byRoute.get(route);
      if (!cells) byRoute.set(route, (cells = new Map()));
      const add = (index: number) => {
        let sum = cells!.get(index);
        if (!sum) cells!.set(index, (sum = new Uint32Array(BINS)));
        for (let i = 0; i < BINS; i++) sum[i] += h[i];
      };
      add(fareCellIndex(window, month));
      add(fareCellIndex(window, null));
      add(fareCellIndex(null, null));
    }
    const routes: Record<string, Array<FareCell | 0>> = {};
    for (const route of [...byRoute.keys()].sort()) {
      const cells = byRoute.get(route)!;
      const row: Array<FareCell | 0> = new Array(FARE_ROW_LENGTH).fill(0);
      for (const [index, h] of cells) row[index] = cellOf(h);
      routes[route] = row;
    }
    return pruneTable({ source: "bts-db1c", from: this.from, to: this.to, minFare: MIN_FARE, routes });
  }
}

/** Cells under MIN_TICKETS become 0 (the page never shows them); routes left with none are dropped. */
export function pruneTable(table: FareTable): FareTable {
  const routes: Record<string, Array<FareCell | 0>> = {};
  for (const [route, row] of Object.entries(table.routes)) {
    const kept = row.map((cell) => (cell && cell[0] >= MIN_TICKETS ? cell : 0));
    if (kept.some((cell) => cell !== 0)) routes[route] = kept;
  }
  return { ...table, routes };
}

/** The table as written to disk: one route per line, so a refresh's diff reads route by route. */
export function tableText(table: FareTable): string {
  const head = JSON.stringify({ source: table.source, from: table.from, to: table.to, minFare: table.minFare });
  const rows = Object.entries(table.routes).map(([route, row]) => `    ${JSON.stringify(route)}: ${JSON.stringify(row)}`);
  return `${head.slice(0, -1)},\n  "routes": {\n${rows.join(",\n")}\n  }\n}\n`;
}

/** [tickets, p25, p50, p75] of a histogram, whole dollars (linear within a bin). */
export function cellOf(h: Uint32Array): FareCell {
  let n = 0;
  for (const v of h) n += v;
  const at = (p: number) => {
    const target = p * n;
    let before = 0;
    for (let i = 0; i < h.length; i++) {
      const count = h[i]!;
      if (count > 0 && before + count >= target) {
        if (i === h.length - 1) return MAX_FARE;
        return Math.round(i * BIN + (BIN * (target - before)) / count);
      }
      before += count;
    }
    return MAX_FARE;
  };
  return [n, at(0.25), at(0.5), at(0.75)];
}

/** Routes, routes with a band in every window, and tickets counted, for the summary. */
export function tableSummary(table: FareTable): { routes: number; allWindows: number; tickets: number } {
  let allWindows = 0;
  let tickets = 0;
  for (const row of Object.values(table.routes)) {
    const all = row[fareCellIndex(null, null)];
    if (all) tickets += all[0];
    if (FARE_WINDOWS.every((w) => { const c = row[fareCellIndex(w, null)]; return !!c && c[0] >= MIN_TICKETS; })) allWindows++;
  }
  return { routes: Object.keys(table.routes).length, allWindows, tickets };
}
