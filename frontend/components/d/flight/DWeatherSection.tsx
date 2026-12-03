"use client";

import { CalendarClock, PlaneLanding, PlaneTakeoff } from "lucide-react";
import { createContext, useContext } from "react";
import { addDays, formatShortDate, formatTime12 } from "@preflight/shared/dates";
import { WEATHER_FORECAST_DAYS } from "@preflight/shared/forecast";
import type { Flight, SectionProps } from "@preflight/shared/types";
import { weatherAt, weatherSourceLine, windText, type AirportWeather, type WeatherHour } from "@preflight/shared/weather";
import type { AirportWeatherState } from "@/lib/d/weather";

/*
 * Version D's weather section under "More detail" (docs/REAL_DATA.md, "Status: airport weather"): the
 * real forecast at both airports for the scheduled departure and arrival hours, from the US National
 * Weather Service (US airports) or Open-Meteo (elsewhere), with its source and update time. Version C's
 * section shows the generator's weather; D never does. Weeks out it says when the forecasts come out.
 * The flight page loads the forecasts (useAirportWeather) and provides them through the context, so the
 * body stays one module-level component.
 */

export const DWeatherContext = createContext<AirportWeatherState>({ status: "off" });

/** From these gusts (mph) at either end, a calm line says what they can mean for the climb or the landing. */
export const GUSTY_MPH = 25;

/** Whether a flight `daysUntil` away is within the forecasts' range (the page asks for them only then). */
export function weatherInRange(daysUntil: number): boolean {
  return daysUntil >= 0 && daysUntil <= WEATHER_FORECAST_DAYS;
}

interface End {
  side: "dep" | "arr";
  code: string;
  date: string;
  time: string;
  weather: AirportWeather | null;
  hour: WeatherHour | null;
}

function endsOf(flight: Flight, airports: Record<string, AirportWeather | null>): End[] {
  const arrDate = addDays(flight.input.date, flight.arriveDayOffset);
  const dep = airports[flight.origin.code] ?? null;
  const arr = airports[flight.destination.code] ?? null;
  return [
    { side: "dep", code: flight.origin.code, date: flight.input.date, time: flight.departTime, weather: dep, hour: weatherAt(dep, flight.input.date, flight.departTime) },
    { side: "arr", code: flight.destination.code, date: arrDate, time: flight.arriveTime, weather: arr, hour: weatherAt(arr, arrDate, flight.arriveTime) },
  ];
}

/** "Partly cloudy, 60°F" */
const headline = (h: WeatherHour) => `${h.condition || "Forecast"}, ${h.tempF}°F`;

/** "JFK partly cloudy, 60°F · LAX sunny, 63°F", or what the section holds before that. */
export function dWeatherTeaser(flight: Flight, state: AirportWeatherState, daysUntil: number): string {
  if (!weatherInRange(daysUntil)) return `Airport forecasts from ${formatShortDate(addDays(flight.input.date, -WEATHER_FORECAST_DAYS))}`;
  if (state.status !== "ready") return `Forecasts for ${flight.origin.code} and ${flight.destination.code}`;
  const parts = endsOf(flight, state.airports)
    .filter((e) => e.hour)
    .map((e) => `${e.code} ${headline(e.hour!).charAt(0).toLowerCase()}${headline(e.hour!).slice(1)}`);
  return parts.length ? parts.join(" · ") : `Forecasts for ${flight.origin.code} and ${flight.destination.code}`;
}

export function DWeatherSection({ flight, ctx }: SectionProps) {
  const state = useContext(DWeatherContext);

  if (!weatherInRange(ctx.daysUntil)) {
    return (
      <p className="flex items-start gap-1.5 text-sm leading-snug text-ink-700">
        <CalendarClock aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-400" />
        <span>
          The forecasts for {flight.origin.code} and {flight.destination.code} come out about a week before departure,
          from {formatShortDate(addDays(flight.input.date, -WEATHER_FORECAST_DAYS))}.
        </span>
      </p>
    );
  }
  if (state.status === "loading" || state.status === "off") return <p className="text-sm leading-snug text-ink-500">Loading the forecasts…</p>;
  if (state.status === "failed") {
    return <p className="text-sm leading-snug text-ink-700">The forecasts didn&rsquo;t load this time. Opening this page again will try once more.</p>;
  }

  const ends = endsOf(flight, state.airports);
  const gusty = ends.some((e) => e.hour?.gustMph != null && e.hour.gustMph >= GUSTY_MPH);
  const sources = [...new Map(ends.filter((e) => e.weather).map((e) => [e.weather!.source, e.weather!])).values()];
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {ends.map((e) => (
          <EndRow key={e.side} end={e} />
        ))}
      </ul>
      {gusty ? (
        <p className="rounded-2xl bg-calm-50/70 p-3.5 text-[13px] leading-snug text-ink-700 ring-1 ring-inset ring-calm-100">
          Gusty wind can make a few minutes of the climb or the landing a little bumpier. It&rsquo;s routine: pilots
          train for it, and airliners are built for far stronger wind.
        </p>
      ) : null}
      {sources.map((w) => (
        <p key={w.source} className="px-1 text-xs leading-snug text-ink-500">
          {weatherSourceLine(w.source, w.issuedAt)}
        </p>
      ))}
    </div>
  );
}

function EndRow({ end }: { end: End }) {
  const Icon = end.side === "dep" ? PlaneTakeoff : PlaneLanding;
  const label = `${end.side === "dep" ? "Departure" : "Arrival"} · ${end.code} · ${formatTime12(end.time)}`;
  const h = end.hour;
  return (
    <li className="flex gap-3 rounded-2xl bg-canvas/70 px-3.5 py-3 ring-1 ring-inset ring-line/70">
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-400" />
      <div className="min-w-0">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">{label}</p>
        {h ? (
          <>
            <p className="mt-1 text-[15px] font-bold leading-snug text-ink-900">{headline(h)}</p>
            <p className="mt-0.5 text-xs leading-snug text-ink-500">
              {windText(h)}
              {h.precipPct !== null && h.precipPct >= 20 ? ` · ${h.precipPct}% chance of rain or snow` : ""}
            </p>
          </>
        ) : end.weather ? (
          <p className="mt-1 text-[13px] leading-snug text-ink-700">
            Not in the forecast yet: it reaches about {end.weather.source === "nws" ? "six and a half days" : "a week"} ahead.
          </p>
        ) : (
          <p className="mt-1 text-[13px] leading-snug text-ink-700">The forecast for {end.code} didn&rsquo;t load this time.</p>
        )}
      </div>
    </li>
  );
}
