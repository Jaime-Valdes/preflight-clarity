import { availabilityFor, WEATHER_FORECAST_DAYS, type Availability } from "@preflight/shared/forecast";

/*
 * What version D can show for one flight, and when (docs/REAL_DATA.md, "Status: what D shows near
 * departure"). The calendar (shared/src/forecast.ts) says when a fact exists in the real world; D shows
 * it only once a real feed for it is connected. Until then the generator's per-flight forecast,
 * assigned aircraft and gate stay out of D at every horizon, and the ratings rest on the measured
 * history (rateFlight without `feeds`).
 *
 *  - forecast: the flight's own turbulence forecast, from 2 days out (NOAA GTG; not connected).
 *  - airframe: the assigned aircraft, its tail and age, from the day before (a status feed; not connected).
 *  - gate: posted on the day (a status feed; not connected).
 *
 * Airport weather is not here: it comes from NOAA's forecast through the day store, and D's weather
 * section shows it when it has loaded (DWeatherSection).
 */
export const D_FEEDS = { forecast: false, airframe: false, gate: false } as const;

/** The calendar's availability, limited to the feeds version D has connected. */
export function dAvailability(daysUntil: number): Availability {
  const calendar = availabilityFor(daysUntil);
  return {
    turbulence: calendar.turbulence && D_FEEDS.forecast,
    weather: calendar.weather,
    weatherDetail: calendar.weatherDetail,
    gate: calendar.gate && D_FEEDS.gate,
    airframe: calendar.airframe && D_FEEDS.airframe,
  };
}

/**
 * The distance version C's shared sections are given in D: far enough out that none of them shows a
 * generated forecast, airframe, gate or weather (they would otherwise switch to the generator's figures
 * near departure). Only for sections that show no date of their own (the sounds).
 */
export function dSectionDays(daysUntil: number): number {
  return Math.max(daysUntil, WEATHER_FORECAST_DAYS + 1);
}
