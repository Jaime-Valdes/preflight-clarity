import { smoothestForYou as smoothestAmong, type DayComparison } from "@preflight/shared/dayCompare";
import type { RatingCategory } from "@preflight/shared/ratings";
import type { FlightOption } from "@preflight/shared/search";
import type { RouteDay } from "@/lib/c/model";
import { monthDay, routeText } from "@/components/c/flight/copy";
import { dViewParams, type DResultsView } from "@/lib/d/view";

/*
 * Version D results: small pure helpers for the list (docs/ITERATION_2.md, docs/ITERATION_3.md).
 * Safe in render / useMemo.
 */

/**
 * The flights on screen that are best for the visitor's priorities (shared/src/dayCompare.ts smoothestForYou):
 * the top "For you" score, when it rests on a real difference at cruise, at takeoff & landing or in aircraft
 * size and is shared by no more than a third of the list. A fact about the list on screen, so it follows the
 * filters, like version C's marks.
 */
export function smoothestForYou(shown: readonly FlightOption[], day: DayComparison, order: readonly RatingCategory[]): ReadonlySet<string> {
  return smoothestAmong(
    shown.map((o) => o.key),
    day,
    order,
  );
}

/** The sort a new search keeps ("For you", the default, isn't carried). */
export function carryFor(view: DResultsView): Record<string, string | undefined> {
  return { sort: dViewParams(view).sort };
}

/** What the sign-up card records as the visitor's context: "JFK → LAX · Nov 26 · 14 flights". */
export function signupContext(day: RouteDay, total: number): string {
  const flights = total === 0 ? "no nonstop flights" : `${total} ${total === 1 ? "flight" : "flights"}`;
  return `${routeText(day.origin, day.destination)} · ${monthDay(day.date)} · ${flights}`;
}
