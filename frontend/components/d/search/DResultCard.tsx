"use client";

import { ArrowRight, Check, ChevronDown, Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState } from "react";
import { displayAircraftName } from "@preflight/shared/aircraft";
import { formatDuration, formatTime12 } from "@preflight/shared/dates";
import { NEUTRAL_TEXT, type Difference, type FlightComparison } from "@preflight/shared/dayCompare";
import type { Rating } from "@preflight/shared/ratings";
import { fareAt, type FlightOption } from "@preflight/shared/search";
import { AirlineMark } from "@/components/c/common/AirlineMark";
import { useHrefs } from "@/components/c/shell/ToolContext";
import { D_LINK, D_PILL_OUTLINE, D_PILL_SELECTED } from "@/components/d/brand/buttons";
import { CategoryIcon } from "@/components/d/brand/CategoryIcon";
import { cloudReact } from "@/components/d/cloud/react";
import { D_MOVE_MS, EASE_OUT, prefersReducedMotion } from "@/components/d/motion/motion";
import { RatingPill } from "@/components/d/ratings/RatingPill";
import { track } from "@/lib/analytics";
import { formatFare } from "@/lib/c/format";
import { MAX_COMPARE, type CompareItem } from "@/lib/c/model";
import { priceDeltaText } from "@/lib/d/view";
import { cn } from "@/lib/cn";
import { usePopOnChange } from "./usePopOnChange";

interface DResultCardProps {
  option: FlightOption;
  /** The flight as a compare-list item (its own route, date, key). */
  item: CompareItem;
  /** Whole days until departure: sets today's fare (fareAt). */
  daysUntil: number;
  /** The flight's four ratings in the visitor's priority order (orderByPriorities), for "Why?". */
  ratings: readonly Rating[];
  /** How it compares with the day's other flights (shared/src/dayCompare.ts). */
  comparison: FlightComparison | undefined;
  /** What sets it apart, in the visitor's order (shownDifferences): every reason its "For you" score counts. */
  differences: readonly Difference[];
  /** Why it carries "Smoothest for you", for "Why?" (smoothestWhy); null when it doesn't. */
  smoothestWhy: string | null;
  /** The day's cheapest fare today, for "+$42 vs cheapest" (null with no flights). */
  cheapest: number | null;
  /** Best on screen for the visitor's priorities, by a real difference (smoothestForYou). */
  smoothestForYou: boolean;
  /** The visitor ranked their priorities: the marker says "for you"; otherwise "overall". */
  chosen: boolean;
  /** Query parameters the Details link keeps (campaign tags from the link that opened the results). */
  campaign?: Record<string, string | undefined>;
  /** The airframe is assigned (≤ 1 day before departure): "assigned" instead of "scheduled". */
  airframe: boolean;
  /** 1-based place in the list, carried to the flight page (`?pos=`) for analytics. */
  position: number;
  inCompare: boolean;
  /** The compare list is full and this flight isn't in it. */
  compareLocked: boolean;
  /** Called with the toggle button (so the caller can keep it clear of the tray). */
  onToggleCompare: (control: HTMLButtonElement) => void;
}

function dayOffset(offset: number): string | null {
  if (offset === 0) return null;
  return offset > 0 ? `+${offset}` : `−${Math.abs(offset)}`;
}

/** The reasons under "Why?" arrive one after another, this far apart. */
const REASON_STAGGER_MS = 40;

/**
 * "Why?" opened: its lines rise their last 6 px in turn while the panel slides open. Position only, so no line
 * is ever dimmed. Played once from the tap, by script rather than by a CSS rule: a rule would play again whenever
 * the card is moved in the list or its page is shown again. Nothing under reduced motion.
 */
function riseInTurn(panel: HTMLElement | null) {
  if (!panel || prefersReducedMotion()) return;
  panel.querySelectorAll<HTMLElement>(".d-results-reason").forEach((line, index) => {
    if (typeof line.animate !== "function") return;
    line.animate([{ transform: "translateY(6px)" }, { transform: "translateY(0)" }], {
      duration: D_MOVE_MS,
      delay: index * REASON_STAGGER_MS,
      easing: EASE_OUT,
      fill: "backwards",
    });
  });
}

/**
 * One flight in version D's results (docs/ITERATION_3.md; look: docs/ui-d-cinematic.md). Compact, so three or
 * more fit a phone screen: who and how much, the times, then what sets this flight apart from the day's other
 * flights, in the visitor's order (at most three lines, one per category, never a negative; "Typical for this route today" or "No
 * smoothness edge today" when nothing does). What the route is usually like is said once, above the list
 * (DRouteSummary). "Why?" slides open the comparison with its figures and the flight's four ratings; the flight
 * page has the rest. No score. The reasons are exactly what its "For you" place and its mark are worked out from
 * (shared/src/dayCompare.ts), so nothing hidden ranks it.
 *
 * Everything that decorates or moves is the same on every card, whatever it shows: the lift under a mouse, the
 * last few pixels of rise as the card scrolls in, the pop of the compare icon, the cloud's reactions. The card is a
 * seat for the companion cloud, which perches on its top edge: the first 9 px of the card stay empty padding.
 */
export function DResultCard({
  option,
  item,
  daysUntil,
  ratings,
  comparison,
  differences,
  cheapest,
  smoothestForYou,
  smoothestWhy,
  chosen,
  campaign,
  airframe,
  position,
  inCompare,
  compareLocked,
  onToggleCompare,
}: DResultCardProps) {
  const hrefs = useHrefs();
  const { flight } = option;
  const titleId = useId();
  const noteId = useId();
  const whyId = useId();
  const [why, setWhy] = useState(false);
  const reasonsRef = useRef<HTMLDivElement>(null);
  // The plus and the check trade places with a small pop, but only when the flight has just gone in or out of
  // the compare list (from this button, or from the tray): a card that simply arrives keeps still.
  const [comparePop, comparePopped] = usePopOnChange(inCompare);
  const depart = formatTime12(flight.departTime);
  const arrive = formatTime12(flight.arriveTime);
  const offset = dayOffset(flight.arriveDayOffset);
  const fare = fareAt(option, daysUntil);
  const fareText = formatFare(fare);
  const delta = priceDeltaText(fare, cheapest);
  const isCheapest = delta === "Cheapest";
  const lead = ratings[0];
  // "For you" only once the visitor has said what matters; until then the lead is on the usual order.
  const smoothestText = chosen ? "Smoothest for you" : "Smoothest overall";
  const compareIcon = cn("size-4", comparePop && "d-pop");
  const details = comparison?.details ?? [];

  function toggleWhy() {
    if (!why) {
      if (lead) track("d_rating_open", { category: lead.category, tier: lead.tier, basis: lead.basis, from: "results" });
      // The cloud leans in to read along: the same lean for every flight.
      cloudReact("curious");
      riseInTurn(reasonsRef.current);
    }
    setWhy((v) => !v);
  }

  return (
    <article data-cloud-seat aria-labelledby={titleId} className="d-lift d-reveal rounded-[24px] bg-surface px-4 pb-2 pt-[13px] shadow-soft sm:px-5">
      {/* Who and how much. */}
      <div className="flex items-start gap-3">
        <AirlineMark code={flight.airline.code} />
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-[15px] font-bold leading-snug text-ink [overflow-wrap:anywhere]">
            {flight.airline.name}
            <span className="sr-only">
              , {flight.flightNumber}, departs {depart}
              {smoothestForYou ? `, ${smoothestText.toLowerCase()} of these flights` : ""}
              {isCheapest ? ", cheapest this day" : ""}
            </span>
          </h3>
          <p className="mt-0.5 text-[13px] leading-snug text-ink-mute">
            <span className="tabular-nums">{flight.flightNumber}</span> · {displayAircraftName(flight.aircraft)}
            {flight.aircraft.bodyType === "wide" ? " · wide-body" : ""}
            <span className="sr-only"> · {airframe ? "assigned aircraft" : "scheduled aircraft"}</span>
          </p>
        </div>
        <p className="shrink-0 text-right">
          <span className="block text-[22px] font-extrabold leading-none tracking-[-0.01em] text-ink tabular-nums">{fareText}</span>
          <span className={cn("mt-1 block text-[12px] tabular-nums", isCheapest ? "font-bold text-ink" : "text-ink-mute")}>{delta}</span>
        </p>
      </div>

      {/* The times on one line (every flight here is nonstop on the searched route). */}
      <p className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-ink">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[16px] font-bold tabular-nums">
          {depart}
          <ArrowRight aria-hidden className="size-3.5 text-ink-mute" strokeWidth={2.5} />
          <span className="sr-only"> to </span>
          {arrive}
          {offset ? (
            <sup className="-ml-1 text-[11px] font-semibold text-ink-mute">
              {offset}
              <span className="sr-only"> day</span>
            </sup>
          ) : null}
        </span>
        <span className="whitespace-nowrap text-[12px] text-ink-mute tabular-nums">
          {formatDuration(flight.blockMin)}
          <span className="sr-only"> nonstop, {flight.origin.code} to {flight.destination.code}</span>
        </span>
      </p>

      {/* What sets it apart from today's other flights. */}
      <div className="mt-2">
        {/* The mark, when it has one: a slim leaf line over its reasons, so it costs the card a line, not a row. */}
        {smoothestForYou ? (
          <p className="mb-1 flex items-center gap-1.5 text-[13px] font-bold leading-tight text-leaf-ink">
            <Sparkles aria-hidden className="size-3.5 shrink-0" strokeWidth={2.5} />
            {smoothestText}
          </p>
        ) : null}
        {differences.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {differences.map((d) => (
              <li key={d.kind} className="flex items-start gap-2 text-[14px] leading-snug text-ink">
                <CategoryIcon category={d.category} size="sm" className="mt-0.5" />
                <span>{d.text}</span>
              </li>
            ))}
          </ul>
        ) : comparison?.caveat ? null : (
          <p className="text-[14px] leading-snug text-ink-mute">{NEUTRAL_TEXT.typical}</p>
        )}
        {/* What counts against it in the "For you" order, said as plainly and quietly: never a reason, never red. */}
        {comparison?.caveat ? <p className={cn("text-[13px] leading-snug text-ink-mute", differences.length > 0 && "mt-1")}>{comparison.caveat}</p> : null}
      </div>

      {/* Slides open in place: how it compares, with the figures, and its four ratings. */}
      <div
        id={whyId}
        ref={reasonsRef}
        className={cn("grid transition-[grid-template-rows] duration-300 ease-out", why ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="mt-3 border-t-2 border-ink/10 pt-3 text-[13px] leading-relaxed text-ink-soft" inert={!why}>
            {smoothestWhy ? <p className="d-results-reason mb-2 text-ink">{smoothestWhy}</p> : null}
            <p className="d-results-reason font-semibold text-ink">How its times compare with today’s other flights</p>
            {details.length > 0 ? (
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {details.map((line) => (
                  <li key={line} className="d-results-reason flex gap-2">
                    <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-slate" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="d-results-reason mt-1.5">No measured times of day to compare for this flight.</p>
            )}
            <p className="d-results-reason mt-3 font-semibold text-ink">Its ratings</p>
            <ul aria-label="Its ratings" className="d-results-reason mt-1.5 flex flex-wrap gap-1.5">
              {ratings.map((r) => (
                <li key={r.category}>
                  <RatingPill rating={r} size="sm" />
                </li>
              ))}
            </ul>
            <p className="d-results-reason mt-2 text-ink-mute">How each rating is worked out, with the numbers, is on the flight page.</p>
          </div>
        </div>
      </div>

      {/* Three quiet actions. */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex flex-col gap-1">
          <button
            type="button"
            aria-pressed={inCompare}
            aria-disabled={compareLocked || undefined}
            aria-describedby={compareLocked ? noteId : undefined}
            onClick={(e) => {
              if (!compareLocked) onToggleCompare(e.currentTarget);
            }}
            // One look at a time: the outline when off (and when the list is full), the selected look when on.
            className={cn(inCompare ? D_PILL_SELECTED : D_PILL_OUTLINE, "h-10 px-3.5 text-[14px]")}
          >
            {inCompare ? (
              <Check key="on" aria-hidden className={compareIcon} onAnimationEnd={comparePopped} />
            ) : (
              <Plus key="off" aria-hidden className={compareIcon} onAnimationEnd={comparePopped} />
            )}
            Compare
            <span className="sr-only"> {flight.flightNumber}</span>
          </button>
          {compareLocked ? (
            <p id={noteId} className="text-xs text-ink-mute">
              Up to {MAX_COMPARE} flights
            </p>
          ) : null}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            aria-expanded={why}
            aria-controls={whyId}
            onClick={toggleWhy}
            className={cn(D_LINK, "d-results-why inline-flex min-h-11 items-center gap-1 rounded-full px-2 text-[14px]")}
          >
            Why?
            <span className="sr-only"> {flight.flightNumber}</span>
            <ChevronDown aria-hidden className={cn("size-4", why && "rotate-180")} />
          </button>
          <Link
            href={hrefs.flight(item, { ...campaign, pos: String(position) })}
            className={cn(D_LINK, "inline-flex h-11 items-center gap-1 rounded-full px-2 text-[15px]")}
          >
            Details
            <span className="sr-only"> for {flight.flightNumber}</span>
            <ArrowRight aria-hidden className="size-4" />
          </Link>
        </div>
      </div>
    </article>
  );
}
