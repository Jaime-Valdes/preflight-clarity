"use client";

import { useEffect, useState } from "react";
import { isAirportWeather, type AirportWeather } from "@preflight/shared/weather";

/*
 * Version D's airport forecasts (docs/REAL_DATA.md, "Status: airport weather"): GET /api/weather/day for
 * a flight's airports and date, once per session (the answer is kept in memory, keyed by airports and
 * date). Only asked within the forecast range (WEATHER_FORECAST_DAYS); weeks out the page says when the
 * forecast comes out instead. A failure is "failed" and is asked again on the next page that needs it.
 */

const TIMEOUT_MS = 8000;

export type AirportWeatherState =
  | { status: "off" }
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; airports: Record<string, AirportWeather | null> };

const answers = new Map<string, Promise<Record<string, AirportWeather | null> | null>>();

async function fetchWeather(airports: readonly string[], date: string): Promise<Record<string, AirportWeather | null> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const params = new URLSearchParams({ airports: airports.join(","), date });
    const response = await fetch(`/api/weather/day?${params.toString()}`, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const body = (await response.json()) as { ok?: unknown; airports?: unknown };
    if (body.ok !== true || !body.airports || typeof body.airports !== "object") return null;
    const out: Record<string, AirportWeather | null> = {};
    for (const code of airports) {
      const w = (body.airports as Record<string, unknown>)[code];
      out[code] = isAirportWeather(w) ? w : null;
    }
    return out;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The forecasts for `airports` on `date` (local), loaded when `enabled`. */
export function useAirportWeather(airports: readonly string[], date: string, enabled: boolean): AirportWeatherState {
  const key = `${airports.join(",")}|${date}`;
  const [state, setState] = useState<{ key: string; value: AirportWeatherState }>({ key: "", value: { status: "off" } });

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let pending = answers.get(key);
    if (!pending) {
      pending = fetchWeather(key.split("|")[0].split(","), date);
      answers.set(key, pending);
    }
    // A failure is forgotten, so the next page asks again.
    void pending.then((value) => {
      if (value === null) answers.delete(key);
      if (live) setState({ key, value: value ? { status: "ready", airports: value } : { status: "failed" } });
    });
    return () => {
      live = false;
    };
  }, [enabled, key, date]);

  if (!enabled) return { status: "off" };
  return state.key === key ? state.value : { status: "loading" };
}
