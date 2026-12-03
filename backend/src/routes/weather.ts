import { Hono } from "hono";
import { getAirport } from "@preflight/shared/airports";
import { addDays, isISODate } from "@preflight/shared/dates";
import type { WeatherDayResponse } from "@preflight/shared/weather";
import { rateLimit } from "../lib/rateLimit";
import { weatherForAirports } from "../lib/weather/index";

export const weather = new Hono();

/** A forecast is updated about hourly; browsers and the web app's proxy may keep one for 15 minutes. */
export const WEATHER_CACHE_CONTROL = "public, max-age=900";
/** At most this many airports in one request (a flight's two, or a compare page's few). */
export const MAX_AIRPORTS = 4;
/** Forecasts reach about 7 days ahead; a day further out is refused rather than answered empty. */
export const MAX_DAYS_AHEAD = 8;

export interface WeatherQuery {
  airports: string[];
  date: string;
}

/** ?airports=JFK,LAX&date=YYYY-MM-DD: catalogue airports, a date from yesterday to MAX_DAYS_AHEAD days ahead (UTC). */
export function validateWeatherQuery(q: { airports?: string; date?: string }, now: Date): { ok: true; query: WeatherQuery } | { ok: false; error: string } {
  const codes = [...new Set((q.airports ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))];
  if (codes.length === 0 || codes.length > MAX_AIRPORTS) return { ok: false, error: `airports: 1 to ${MAX_AIRPORTS} codes` };
  if (!codes.every((c) => /^[A-Z]{3}$/.test(c) && getAirport(c))) return { ok: false, error: "airports: unknown code" };
  const date = q.date ?? "";
  if (!isISODate(date)) return { ok: false, error: "date: YYYY-MM-DD" };
  const today = now.toISOString().slice(0, 10);
  if (date < addDays(today, -1) || date > addDays(today, MAX_DAYS_AHEAD)) return { ok: false, error: "date: outside the forecast range" };
  return { ok: true, query: { airports: codes, date } };
}

/**
 * Each airport's hourly forecast for the local day and the day after (docs/REAL_DATA.md, "Status: airport
 * weather"): the US National Weather Service for US airports, Open-Meteo elsewhere. An airport whose source
 * could not answer is null; the request itself still succeeds.
 */
weather.get("/day", rateLimit, async (c) => {
  const check = validateWeatherQuery({ airports: c.req.query("airports"), date: c.req.query("date") }, new Date());
  if (!check.ok) return c.json<WeatherDayResponse>({ ok: false, error: check.error }, 400);
  const airports = await weatherForAirports(check.query.airports, check.query.date);
  // Keep a complete answer for a while; one with a missing airport only briefly, so a retry can fill it.
  c.header("Cache-Control", Object.values(airports).every(Boolean) ? WEATHER_CACHE_CONTROL : "public, max-age=60");
  return c.json<WeatherDayResponse>({ ok: true, date: check.query.date, airports });
});
