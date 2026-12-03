import { addDays } from "@preflight/shared/dates";
import { getAirport } from "@preflight/shared/airports";
import { compassFrom, sentenceCase, wmoCondition, type AirportWeather, type WeatherHour } from "@preflight/shared/weather";

/*
 * Airport weather forecasts for version D (docs/REAL_DATA.md, "Status: airport weather").
 *
 *  - US airports: the US National Weather Service (api.weather.gov; public domain, free, no key). The
 *    airport's forecast grid point (/points/{lat},{lon}, kept per process), its hourly forecast (condition,
 *    temperature, wind, chance of precipitation; about 156 hours ahead) and its raw grid for the gusts.
 *  - Elsewhere: Open-Meteo (api.open-meteo.com; free for non-commercial use, CC BY 4.0, credited on the page).
 *
 * Each airport's answer is kept 30 minutes per process (a failure 5), and a source gets FETCH_TIMEOUT_MS.
 * Only the hours of the requested local day and the day after are returned.
 */

const NWS = "https://api.weather.gov";
const OPEN_METEO = "https://api.open-meteo.com/v1/forecast";
/** NWS asks every client to name itself; a generic name, no personal contact. */
const USER_AGENT = "preflight-clarity prototype (github.com/Jaime-Valdes/preflight-clarity)";
export const FETCH_TIMEOUT_MS = 4000;
const KEEP_MS = 30 * 60_000;
const KEEP_FAILURE_MS = 5 * 60_000;
const KM_H_TO_MPH = 0.621371;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

interface Kept {
  at: number;
  weather: AirportWeatherAll | null;
}

/** An airport's whole forecast (every hour the source gave), before the day is cut out. */
export interface AirportWeatherAll extends Omit<AirportWeather, "hours"> {
  hours: WeatherHour[];
}

const kept = new Map<string, Kept>();
const gridPoints = new Map<string, string>();

/** For tests: forget every kept answer and grid point. */
export function clearWeatherCache(): void {
  kept.clear();
  gridPoints.clear();
}

/** The forecast for each code (catalogue airports only), cut to the local `date` and the day after. */
export async function weatherForAirports(codes: readonly string[], date: string, now: number = Date.now(), fetcher: Fetcher = fetch): Promise<Record<string, AirportWeather | null>> {
  const next = addDays(date, 1);
  const entries = await Promise.all(
    codes.map(async (code) => {
      const all = await airportWeather(code, now, fetcher);
      if (!all) return [code, null] as const;
      const hours = all.hours.filter((h) => h.time.startsWith(date) || h.time.startsWith(next));
      return [code, { ...all, hours }] as const;
    }),
  );
  return Object.fromEntries(entries);
}

async function airportWeather(code: string, now: number, fetcher: Fetcher): Promise<AirportWeatherAll | null> {
  const hit = kept.get(code);
  if (hit && now - hit.at < (hit.weather ? KEEP_MS : KEEP_FAILURE_MS)) return hit.weather;
  const airport = getAirport(code);
  let weather: AirportWeatherAll | null = null;
  if (airport) {
    try {
      weather = airport.country === "US" ? await fromNws(code, airport.lat, airport.lon, fetcher) : await fromOpenMeteo(code, airport.lat, airport.lon, fetcher);
    } catch (error) {
      console.warn(`weather: ${code} failed: ${error instanceof Error ? error.message : String(error)}`);
      weather = null;
    }
  }
  kept.set(code, { at: now, weather });
  return weather;
}

async function getJson(fetcher: Fetcher, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT, ...headers }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

// ── National Weather Service ────────────────────────────────────────────────

async function fromNws(code: string, lat: number, lon: number, fetcher: Fetcher): Promise<AirportWeatherAll> {
  const headers = { Accept: "application/geo+json" };
  let grid = gridPoints.get(code);
  if (!grid) {
    const points = (await getJson(fetcher, `${NWS}/points/${lat.toFixed(4)},${lon.toFixed(4)}`, headers)) as { properties?: { gridId?: string; gridX?: number; gridY?: number } };
    const p = points.properties;
    if (!p?.gridId || typeof p.gridX !== "number" || typeof p.gridY !== "number") throw new Error("no grid point");
    grid = `${p.gridId}/${p.gridX},${p.gridY}`;
    gridPoints.set(code, grid);
  }
  const [hourly, raw] = await Promise.all([
    getJson(fetcher, `${NWS}/gridpoints/${grid}/forecast/hourly`, headers),
    // The gusts are only in the raw grid; without them the forecast still stands.
    getJson(fetcher, `${NWS}/gridpoints/${grid}`, headers).catch(() => null),
  ]);
  return parseNws(code, hourly, raw);
}

interface NwsPeriod {
  startTime?: string;
  temperature?: number;
  temperatureUnit?: string;
  windSpeed?: string;
  windDirection?: string;
  shortForecast?: string;
  probabilityOfPrecipitation?: { value?: number | null };
}

/** NWS hourly forecast (+ the raw grid's windGust series) → hours. Exported for the tests. */
export function parseNws(code: string, hourly: unknown, raw: unknown): AirportWeatherAll {
  const props = (hourly as { properties?: { updateTime?: string; generatedAt?: string; periods?: NwsPeriod[] } })?.properties;
  const periods = Array.isArray(props?.periods) ? props.periods : [];
  if (periods.length === 0) throw new Error("no hourly periods");
  const gusts = gustSeries(raw);
  const hours: WeatherHour[] = [];
  for (const p of periods) {
    if (typeof p.startTime !== "string" || typeof p.temperature !== "number") continue;
    const local = p.startTime.slice(0, 13);
    if (!/^\d{4}-\d\d-\d\dT\d\d$/.test(local)) continue;
    const tempF = p.temperatureUnit === "C" ? Math.round((p.temperature * 9) / 5 + 32) : p.temperature;
    const speeds = (p.windSpeed ?? "").match(/\d+/g)?.map(Number) ?? [];
    const windMph = speeds.length ? Math.max(...speeds) : 0;
    const startMs = Date.parse(p.startTime);
    const gustKmh = Number.isFinite(startMs) ? gusts.find((g) => startMs >= g.from && startMs < g.to)?.value : undefined;
    const gustMph = gustKmh !== undefined && gustKmh !== null ? Math.round(gustKmh * KM_H_TO_MPH) : null;
    const from = (p.windDirection ?? "").trim().toUpperCase();
    hours.push({
      time: `${local}:00`,
      condition: sentenceCase(p.shortForecast ?? ""),
      tempF: Math.round(tempF),
      windMph,
      windFrom: /^[NSEW]{1,3}$/.test(from) ? from : null,
      gustMph: gustMph !== null && gustMph > 0 ? gustMph : null,
      precipPct: typeof p.probabilityOfPrecipitation?.value === "number" ? Math.round(p.probabilityOfPrecipitation.value) : null,
    });
  }
  return { code, source: "nws", issuedAt: props?.updateTime ?? props?.generatedAt ?? "", hours };
}

/** The raw grid's windGust values (km/h) as UTC intervals: "2026-12-02T19:00:00+00:00/PT2H". */
function gustSeries(raw: unknown): Array<{ from: number; to: number; value: number | null }> {
  const g = (raw as { properties?: { windGust?: { uom?: string; values?: Array<{ validTime?: string; value?: number | null }> } } })?.properties?.windGust;
  if (!g || !Array.isArray(g.values)) return [];
  const factor = g.uom && /m_s-1/.test(g.uom) ? 3.6 : 1;
  const out: Array<{ from: number; to: number; value: number | null }> = [];
  for (const v of g.values) {
    const [start, duration] = (v.validTime ?? "").split("/");
    const from = Date.parse(start ?? "");
    const ms = isoDurationMs(duration ?? "");
    if (!Number.isFinite(from) || ms <= 0) continue;
    out.push({ from, to: from + ms, value: typeof v.value === "number" ? v.value * factor : null });
  }
  return out;
}

/** "P1DT6H" → milliseconds (days and hours only, as NWS writes them); 0 when it doesn't parse. */
export function isoDurationMs(duration: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(duration);
  if (!m) return 0;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
}

// ── Open-Meteo ──────────────────────────────────────────────────────────────

async function fromOpenMeteo(code: string, lat: number, lon: number, fetcher: Fetcher): Promise<AirportWeatherAll> {
  const params = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    hourly: "temperature_2m,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation_probability",
    temperature_unit: "fahrenheit",
    wind_speed_unit: "mph",
    timezone: "auto",
    forecast_days: "8",
  });
  return parseOpenMeteo(code, await getJson(fetcher, `${OPEN_METEO}?${params.toString()}`), new Date().toISOString());
}

/** Open-Meteo hourly arrays → hours. Exported for the tests. */
export function parseOpenMeteo(code: string, body: unknown, fetchedAt: string): AirportWeatherAll {
  const h = (body as { hourly?: Record<string, unknown[]> })?.hourly;
  const times = Array.isArray(h?.time) ? (h.time as unknown[]) : [];
  if (times.length === 0) throw new Error("no hourly times");
  const at = (name: string, i: number): number | null => {
    const v = (h?.[name] as unknown[] | undefined)?.[i];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const hours: WeatherHour[] = [];
  times.forEach((t, i) => {
    const temp = at("temperature_2m", i);
    const wmo = at("weather_code", i);
    if (typeof t !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:00$/.test(t) || temp === null || wmo === null) return;
    const gust = at("wind_gusts_10m", i);
    hours.push({
      time: t,
      condition: wmoCondition(wmo),
      tempF: Math.round(temp),
      windMph: Math.round(at("wind_speed_10m", i) ?? 0),
      windFrom: compassFrom(at("wind_direction_10m", i)),
      gustMph: gust !== null && gust > 0 ? Math.round(gust) : null,
      precipPct: at("precipitation_probability", i),
    });
  });
  // Open-Meteo gives no issue time; the time it was fetched stands in.
  return { code, source: "open-meteo", issuedAt: fetchedAt, hours };
}
