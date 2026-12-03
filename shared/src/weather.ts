/*
 * Real airport weather for version D (docs/REAL_DATA.md, "Status: airport weather"): the backend's
 * GET /weather/day answers with each airport's hourly forecast for the local day of travel and the day
 * after (an arrival can land the next day), from the US National Weather Service for US airports and
 * Open-Meteo for the rest. Pure: no fetch, no Node APIs, so the backend, the frontend and the checks
 * share one shape and one way of picking the hour.
 */

export type WeatherSource = "nws" | "open-meteo";

/** One forecast hour at an airport, in its local time. */
export interface WeatherHour {
  /** Local wall-clock hour at the airport, "YYYY-MM-DDTHH:00". */
  time: string;
  /** "Mostly cloudy", "Light rain"… (NWS's short forecast, or Open-Meteo's WMO weather code in words). */
  condition: string;
  tempF: number;
  /** Sustained wind, mph. */
  windMph: number;
  /** "NW"; null when the wind has no direction (calm or variable). */
  windFrom: string | null;
  /** Gusts, mph; null when none are forecast. */
  gustMph: number | null;
  /** Chance of precipitation in the hour, %; null when not given. */
  precipPct: number | null;
}

export interface AirportWeather {
  code: string;
  source: WeatherSource;
  /** When the forecast was issued or last updated (ISO, UTC), as the source states it. */
  issuedAt: string;
  /** Hours on the requested local day and the day after, by time. Empty when the forecast doesn't reach them yet. */
  hours: WeatherHour[];
}

/** GET /weather/day: each requested airport's forecast, or null where the source could not answer. */
export interface WeatherDayResponse {
  ok: boolean;
  date?: string;
  airports?: Record<string, AirportWeather | null>;
  error?: string;
}

/** The credit under a forecast. */
export function weatherSourceLine(source: WeatherSource, issuedAt: string): string {
  const when = issuedAtWords(issuedAt);
  return source === "nws"
    ? `Forecast: US National Weather Service${when ? ` · updated ${when}` : ""}`
    : `Forecast: Open-Meteo (CC BY 4.0)${when ? ` · updated ${when}` : ""}`;
}

/** "Dec 3, 6:01 AM UTC" from an ISO instant; "" when it doesn't parse. */
function issuedAtWords(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? "AM" : "PM"} UTC`;
}

/**
 * The forecast hour a local moment falls in ("YYYY-MM-DD", "HH:MM"): the hour that starts at or before
 * it on that day. Null when the forecast doesn't cover it (too far ahead, or already past).
 */
export function weatherAt(weather: AirportWeather | null | undefined, date: string, time: string): WeatherHour | null {
  if (!weather) return null;
  const key = `${date}T${time.slice(0, 2)}:00`;
  return weather.hours.find((h) => h.time === key) ?? null;
}

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"] as const;

/** 315 → "NW"; null for a missing direction. */
export function compassFrom(degrees: number | null | undefined): string | null {
  if (degrees === null || degrees === undefined || !Number.isFinite(degrees)) return null;
  return COMPASS[Math.round((((degrees % 360) + 360) % 360) / 22.5) % 16];
}

/** "North-west" for "NW", for screen readers and sentences. */
export function compassWords(from: string): string {
  const words: Record<string, string> = { N: "north", S: "south", E: "east", W: "west" };
  const parts = from.split("").map((c) => words[c] ?? c);
  if (parts.length === 3) return `${cap(parts[0])}-${parts[1]}-${parts[2]}`;
  return parts.length === 2 ? `${cap(parts[0])}-${parts[1]}` : cap(parts[0]);
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Open-Meteo's WMO weather codes in plain words (https://open-meteo.com/en/docs, "WMO Weather interpretation codes"). */
export function wmoCondition(code: number): string {
  if (code === 0) return "Clear";
  if (code === 1) return "Mostly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Cloudy";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code === 61 || code === 80) return "Light rain";
  if (code === 63 || code === 81) return "Rain";
  if (code === 65 || code === 82) return "Heavy rain";
  if (code === 66 || code === 67) return "Freezing rain";
  if (code === 71 || code === 85) return "Light snow";
  if (code === 73) return "Snow";
  if (code === 75 || code === 86) return "Heavy snow";
  if (code === 77) return "Snow grains";
  if (code === 95) return "Thunderstorms";
  if (code === 96 || code === 99) return "Thunderstorms with hail";
  return "Mixed weather";
}

/** NWS short forecasts are title case ("Mostly Cloudy"); the page writes sentence case. */
export function sentenceCase(text: string): string {
  const t = text.trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : t;
}

/** "Wind NW 12 mph, gusts to 25" / "Light wind" (under 5 mph). */
export function windText(h: Pick<WeatherHour, "windMph" | "windFrom" | "gustMph">): string {
  if (h.windMph < 5 && (h.gustMph === null || h.gustMph < 15)) return "Light wind";
  const base = `Wind ${h.windFrom ? `${h.windFrom} ` : ""}${Math.round(h.windMph)} mph`;
  return h.gustMph !== null && h.gustMph >= h.windMph + 5 ? `${base}, gusts to ${Math.round(h.gustMph)}` : base;
}

/** A received airport forecast has the contract's shape (checked by type, so a corrupt body can't throw later). */
export function isAirportWeather(value: unknown): value is AirportWeather {
  if (!value || typeof value !== "object") return false;
  const w = value as Partial<AirportWeather>;
  return (
    typeof w.code === "string" &&
    (w.source === "nws" || w.source === "open-meteo") &&
    typeof w.issuedAt === "string" &&
    Array.isArray(w.hours) &&
    w.hours.every(
      (h) =>
        h &&
        typeof h.time === "string" &&
        typeof h.condition === "string" &&
        typeof h.tempF === "number" &&
        typeof h.windMph === "number" &&
        (h.windFrom === null || typeof h.windFrom === "string") &&
        (h.gustMph === null || typeof h.gustMph === "number") &&
        (h.precipPct === null || typeof h.precipPct === "number"),
    )
  );
}
