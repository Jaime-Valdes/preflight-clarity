"use client";

import { Check, Heart } from "lucide-react";
import { useState } from "react";
import { compareDay, differenceKinds, smoothestForYou, smoothRank } from "@preflight/shared/dayCompare";
import { priceRank, type Rating, type RatingCategory } from "@preflight/shared/ratings";
import type { RouteHistoryDay } from "@preflight/shared/routeHistory";
import { fareAt, type FlightOption } from "@preflight/shared/search";
import { D_PILL_PRIMARY, D_PILL_SELECTED } from "@/components/d/brand/buttons";
import { cloudReact } from "@/components/d/cloud/react";
import { ringFrom } from "@/components/d/motion/motion";
import { track } from "@/lib/analytics";
import { itemId, parseItemId, type CompareItem } from "@/lib/c/model";
import { chooseFlight, clearChoice, useChoice } from "@/lib/d/choice";
import { notePick } from "@/lib/d/flightDayPack";
import { orderKey } from "@/lib/d/priorities";
import { cn } from "@/lib/cn";

/*
 * "I'd pick this flight" (docs/ITERATION_2.md): the one signal version D is
 * built to collect — would the visitor take this flight, given its ratings
 * and its price against the day's cheapest? A toggle, remembered per route
 * and day (lib/d/choice.ts); nothing is booked, and the copy says so. Logs
 * d_flight_chosen with the flight's tiers, price rank, the dollars over the
 * cheapest flight that day and, when the pick replaces an earlier one for the
 * same route and day, the replaced flight's key (docs/ANALYTICS.md).
 *
 * Look (docs/ui-d-cinematic.md, "Small interactions"): the royal primary at
 * rest; picked, the selected look (royal-100, a royal ring and label), never a
 * rating's colour. The pick is the study's measured outcome, so it is
 * acknowledged and never rewarded: one soft ring leaves the control and the
 * cloud nods, and withdrawing a pick gets exactly the same ring and nod.
 * Neither call is told anything about the flight.
 */

/** The compact tile keeps its own shape (a table cell is no place for a pill) and takes the kit's colours and states. */
const TILE = "inline-flex min-h-11 w-full items-center justify-center rounded-2xl px-2 py-2 text-[13px] leading-tight";

export type ChooseFrom = "flight" | "compare";

interface ChooseButtonProps {
  /** The flight as a compare item (its own airports, the date, the key). */
  item: CompareItem;
  option: FlightOption;
  /** The flights still to leave that day, for the price rank and the dollars over the cheapest. */
  options: readonly FlightOption[];
  /** Whole days from today to departure (0 = today): the fares at this lead time. */
  daysUntil: number;
  /** The flight's four ratings, in any order. */
  ratings: readonly Rating[];
  /** The day's measured history (the day store's), for how the flight compares with the day's others (dayStanding). */
  history: RouteHistoryDay | null | undefined;
  /** The visitor's priority order (logged as `priorities`). */
  order: readonly RatingCategory[];
  /** 1-based place in the results list the flight was opened from; null elsewhere. */
  position: number | null;
  from: ChooseFrom;
  /** "sm": a compact tile for a table cell — a short label, the full text for screen readers, no note under it. */
  size?: "md" | "sm";
  className?: string;
}

/** The four tiers as analytics properties (d_flight_view, d_flight_chosen). */
export function tierProps(ratings: readonly Rating[]): {
  cruise_tier: string | null;
  takeoff_landing_tier: string | null;
  aircraft_tier: string | null;
  space_tier: string | null;
} {
  const tier = (category: RatingCategory) => ratings.find((r) => r.category === category)?.tier ?? null;
  return {
    cruise_tier: tier("cruise"),
    takeoff_landing_tier: tier("takeoff_landing"),
    aircraft_tier: tier("aircraft"),
    space_tier: tier("space"),
  };
}

/**
 * How the flight stands among the day's flights for this visitor (docs/ITERATION_3.md), as analytics properties
 * (d_flight_view, d_flight_chosen): the differences its results card shows (comma-separated kinds, "" for the
 * neutral line), its rank on the For you score (1 = best, ties share it) among how many, whether it is marked
 * "Smoothest for you" among them, and whether the day's flights look about the same for smoothness. The ranks are
 * null when the flight is not among `options` (it has left).
 */
export function dayStanding(
  key: string,
  options: readonly FlightOption[],
  history: RouteHistoryDay | null | undefined,
  date: string,
  order: readonly RatingCategory[],
): { differences: string; caveat: boolean; smooth_rank: number | null; smooth_rank_of: number; smoothest_for_you: boolean; day_all_same: boolean } {
  // The ratings only feed the route summary's fallback words, which nothing here reads.
  const day = compareDay(options, new Map(), history, date);
  const keys = options.map((o) => o.key);
  const listed = keys.includes(key);
  return {
    differences: differenceKinds(day.byKey.get(key), order),
    caveat: Boolean(day.byKey.get(key)?.caveat),
    smooth_rank: listed ? smoothRank(key, keys, day, order) : null,
    smooth_rank_of: keys.length,
    smoothest_for_you: listed && smoothestForYou(keys, day, order).has(key),
    day_all_same: day.allSame,
  };
}

/** Where a fare stands among the day's fares: its rank (1 = cheapest, ties share it) and the dollars over the cheapest. */
export function priceStanding(price: number, fares: readonly number[]): { price_rank: number; dollars_over_cheapest: number } {
  const cheapest = fares.length ? Math.min(...fares) : price;
  return { price_rank: priceRank(fares, price), dollars_over_cheapest: Math.max(0, price - cheapest) };
}

export function ChooseButton({ item, option, options, daysUntil, ratings, history, order, position, from, size = "md", className }: ChooseButtonProps) {
  // The pick for this route and day, if any: this flight (chosen) or another one (which a pick here replaces).
  const current = useChoice(item);
  const chosen = current === itemId(item);
  const [announcement, setAnnouncement] = useState("");

  const toggle = (button: HTMLElement) => {
    const next = !chosen;
    // A pick replaces any earlier pick for the same route and day; the event names it, so the funnel can
    // count one pick per route and day (the last event per browser) instead of two.
    const replaced = next && current ? (parseItemId(current)?.key ?? null) : null;
    if (next) chooseFlight(item);
    else clearChoice(item);
    // The Flight Day Pack's after_pick dialog (docs/FLIGHT_DAY_PACK.md) opens now, the same for every flight:
    // it is told only which page this is (one flight's page, or the compare page), and the button for the focus.
    if (next) notePick(from === "compare" ? "compare" : `flight:${itemId(item)}`, button);
    const price = fareAt(option, daysUntil);
    track("d_flight_chosen", {
      key: item.key,
      origin: item.origin,
      destination: item.destination,
      date: item.date,
      days_until: daysUntil,
      ...tierProps(ratings),
      price,
      ...priceStanding(
        price,
        options.map((o) => fareAt(o, daysUntil)),
      ),
      position,
      from,
      priorities: orderKey(order),
      chosen: next,
      replaced_key: replaced,
      ...dayStanding(item.key, options, history, item.date, order),
    });
    setAnnouncement(
      next ? `${option.flight.flightNumber} noted as your pick. Nothing is booked.` : `Pick withdrawn for ${option.flight.flightNumber}.`,
    );
  };

  const compact = size === "sm";
  return (
    <div className={className}>
      <button
        type="button"
        aria-pressed={chosen}
        onClick={(event) => {
          toggle(event.currentTarget);
          // The same for a pick and for a withdrawal.
          ringFrom(event.currentTarget);
          cloudReact("nod");
        }}
        className={
          // A table cell is about 88 px wide on phones: a soft tile with a short label, never a wrapped blob.
          compact
            ? cn(TILE, chosen ? "d-btn-selected font-bold" : "d-btn-primary font-extrabold")
            : cn(chosen ? D_PILL_SELECTED : D_PILL_PRIMARY, "h-14 w-full px-6 text-[17px]")
        }
      >
        {compact ? (
          <>
            <span aria-hidden className="flex flex-wrap items-center justify-center gap-x-1.5 text-center">
              {chosen ? (
                <>
                  <span className="inline-flex items-center gap-1">
                    Picked
                    <Check className="size-3.5 shrink-0" strokeWidth={2.5} />
                  </span>
                  <span className="font-semibold">
                    <span className="hidden sm:inline">· </span>change
                  </span>
                </>
              ) : (
                "Pick"
              )}
            </span>
            <span className="sr-only">
              {chosen ? "Your pick · change" : "I’d pick this flight"} {option.flight.flightNumber}
            </span>
          </>
        ) : (
          <>
            {chosen ? (
              <>
                <Check aria-hidden className="size-4 shrink-0" strokeWidth={2.5} />
                <span className="min-w-0 text-center">
                  Your pick
                  <span className="font-semibold"> · change</span>
                </span>
              </>
            ) : (
              <>
                <Heart aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 text-center">I&rsquo;d pick this flight</span>
              </>
            )}
            <span className="sr-only"> {option.flight.flightNumber}</span>
          </>
        )}
      </button>
      {compact ? null : (
        <p className="mt-2 text-center text-xs leading-snug text-ink-mute">
          {chosen ? "Noted — nothing is booked" : "Just a note for us — nothing is booked here."}
        </p>
      )}
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
