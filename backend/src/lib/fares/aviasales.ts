/*
 * The lowest fare Aviasales users found lately for a route-day (docs/REAL_DATA.md, "Status: fares"): the Aviasales
 * Data API through Travelpayouts (prices_for_dates, v3), a cache of the cheapest fare found per route and day by
 * Aviasales users' searches, kept 2 to 7 days. One request covers a route's month (one fare per day, nonstop, one
 * way); the answer is kept CACHE_MS per process, a failure FAILURE_MS, so a route's month is asked for at most a
 * few times a day.
 *
 * Keys: TRAVELPAYOUTS_TOKEN (sent in the X-Access-Token header, never logged) and TRAVELPAYOUTS_MARKER (our
 * partner id, added to the Aviasales link so a booking there is credited). Without the token nothing is asked.
 */
import type { RecentFare } from "@preflight/shared/fares";

const API = "https://api.travelpayouts.com/aviasales/v3/prices_for_dates";
const SITE = "https://www.aviasales.com";
const TIMEOUT_MS = 2_500;
const CACHE_MS = 3 * 60 * 60_000;
const FAILURE_MS = 10 * 60_000;
const CAPACITY = 2_000;

export interface AviasalesConfig {
  token: string;
  marker: string | null;
}

export function aviasalesConfig(env: Record<string, string | undefined> = process.env): AviasalesConfig | null {
  const token = env.TRAVELPAYOUTS_TOKEN?.trim();
  if (!token) return null;
  const marker = env.TRAVELPAYOUTS_MARKER?.trim();
  return { token, marker: marker && /^\d+$/.test(marker) ? marker : null };
}

interface Entry {
  at: number;
  ttl: number;
  /** "YYYY-MM-DD" → the day's lowest fare. */
  days: Map<string, RecentFare>;
}

export interface AviasalesDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

/** "29112026" → "2026-11-29". */
function foundOnOf(link: string): string | null {
  const m = /[?&]search_date=(\d{2})(\d{2})(\d{4})/.exec(link);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

/**
 * The API's rows for a route's month → the lowest fare per local departure day, for rows that really fly
 * origin → destination nonstop (the API answers for the city, so a JFK question can bring EWR rows).
 */
export function lowestByDay(rows: unknown, origin: string, destination: string, marker: string | null): Map<string, RecentFare> {
  const days = new Map<string, RecentFare>();
  if (!Array.isArray(rows)) return days;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (r.origin_airport !== origin || r.destination_airport !== destination) continue;
    if (typeof r.transfers === "number" && r.transfers !== 0) continue;
    const price = Number(r.price);
    const at = typeof r.departure_at === "string" ? r.departure_at : "";
    const link = typeof r.link === "string" ? r.link : "";
    if (!(price > 0) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at) || !link.startsWith("/search/")) continue;
    const day = at.slice(0, 10);
    const known = days.get(day);
    if (known && known.price <= price) continue;
    days.set(day, {
      price: Math.round(price),
      airline: typeof r.airline === "string" ? r.airline : "",
      flightNumber: String(r.flight_number ?? ""),
      departure: at.slice(0, 16),
      foundOn: foundOnOf(link),
      link: `${SITE}${link}${marker ? `&marker=${marker}` : ""}`,
    });
  }
  return days;
}

/** Aviasales' search for one adult, one way, on the day: /search/JFK0512LAX1 (day and month, then the destination). */
export function aviasalesSearchLink(origin: string, destination: string, date: string, marker: string | null): string | null {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  if (!m || !/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) return null;
  return `${SITE}/search/${origin}${m[2]}${m[1]}${destination}1${marker ? `?marker=${marker}` : ""}`;
}

export class AviasalesFares {
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Entry>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly config: () => AviasalesConfig | null,
    deps: AviasalesDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = deps.now ?? Date.now;
  }

  /** The day's Aviasales search link, or null without the keys. */
  searchLink(origin: string, destination: string, date: string): string | null {
    const config = this.config();
    return config ? aviasalesSearchLink(origin, destination, date, config.marker) : null;
  }

  /** The lowest fare found lately for the day ("YYYY-MM-DD"), or null (none found, no token, or no answer in time). */
  async lowestFor(origin: string, destination: string, date: string): Promise<RecentFare | null> {
    const config = this.config();
    if (!config || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const key = `${origin}-${destination}|${date.slice(0, 7)}`;
    const now = this.now();
    let entry = this.cache.get(key);
    if (!entry || now - entry.at > entry.ttl) {
      let running = this.pending.get(key);
      if (!running) {
        running = this.load(config, origin, destination, date.slice(0, 7)).finally(() => this.pending.delete(key));
        this.pending.set(key, running);
      }
      entry = await running;
      this.cache.delete(key);
      this.cache.set(key, entry);
      while (this.cache.size > CAPACITY) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    return entry.days.get(date) ?? null;
  }

  private async load(config: AviasalesConfig, origin: string, destination: string, month: string): Promise<Entry> {
    const q = new URLSearchParams({
      origin,
      destination,
      departure_at: month,
      one_way: "true",
      direct: "true",
      currency: "usd",
      market: "us",
      sorting: "price",
      limit: "1000",
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`${API}?${q.toString()}`, {
        headers: { "X-Access-Token": config.token, accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { success?: unknown; data?: unknown };
      if (body.success !== true) throw new Error("the answer says it did not succeed");
      return { at: this.now(), ttl: CACHE_MS, days: lowestByDay(body.data, origin, destination, config.marker) };
    } catch (err) {
      console.warn(`aviasales: ${origin}-${destination} ${month}: ${err instanceof Error ? err.message : String(err)}`);
      return { at: this.now(), ttl: FAILURE_MS, days: new Map() };
    } finally {
      clearTimeout(timer);
    }
  }
}
