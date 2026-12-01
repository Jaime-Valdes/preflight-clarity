/*
 * Version D's real fares on a route-day (docs/REAL_DATA.md, "Status: fares"): what travellers paid on the route,
 * from the table backend/scripts/fares/build.ts precomputes from the US DOT's ticket survey (bundled; refresh
 * monthly), and the lowest fare Aviasales users found lately for the day (aviasales.ts). GET /flights/day attaches
 * them as `fares`: a few hundred bytes, never cached with the day.
 */
import { routeFares, type FareTable, type RouteFares } from "@preflight/shared/fares";
import type { RouteDaySchedule } from "@preflight/shared/schedule";
import { AviasalesFares, aviasalesConfig } from "./aviasales";
import table from "./fare-bands.json" with { type: "json" };

export const FARE_TABLE = table as unknown as FareTable;

export const aviasales = new AviasalesFares(() => aviasalesConfig());

/**
 * The day's fares: the route's bands for its month of travel and the day's recent fare. Undefined when the table
 * has no such nonstop route and Aviasales has nothing either; never throws (a broken table or an API that doesn't
 * answer costs the day only its fares).
 */
export async function faresForSchedule(
  schedule: RouteDaySchedule,
  source: FareTable = FARE_TABLE,
  recentSource: Pick<AviasalesFares, "lowestFor" | "searchLink"> = aviasales,
): Promise<RouteFares | undefined> {
  const month = Number(schedule.date.slice(5, 7));
  let fares: RouteFares | null = null;
  try {
    fares = routeFares(source, schedule.origin, schedule.destination, month);
  } catch (err) {
    console.error("flights/day: the fare table could not be read", err instanceof Error ? err.message : err);
  }
  let recent = null;
  try {
    recent = await recentSource.lowestFor(schedule.origin, schedule.destination, schedule.date);
  } catch (err) {
    console.warn("flights/day: no recent fare", err instanceof Error ? err.message : err);
  }
  const search = recentSource.searchLink(schedule.origin, schedule.destination, schedule.date);
  if (!fares && !recent && !search) return undefined;
  if (fares) return { ...fares, recent, search };
  return {
    source: "bts-db1c",
    from: source.from,
    to: source.to,
    route: `${schedule.origin}-${schedule.destination}`,
    month,
    windows: [null, null, null],
    recent,
    search,
  };
}
