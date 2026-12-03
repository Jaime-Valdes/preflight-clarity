"use client";

import { Armchair } from "lucide-react";
import type { Flight, SectionContext, SectionProps } from "@preflight/shared/types";
import { BenchmarkLine } from "@/components/c/flight/BenchmarkLine";
import { AircraftSection } from "@/components/dashboard/AircraftSection";
import { SoundsSection, soundsTeaser } from "@/components/dashboard/SoundsSection";
import { dSectionDays } from "@/lib/d/feeds";
import { fleetAgeFor, type FleetAge } from "@/lib/d/fleetAges";
import { yearsText } from "@/components/c/compare/facts";
import { possessive } from "@/components/dashboard/trust/format";

/*
 * Version D's bodies for three of version C's sections under "More detail" (docs/REAL_DATA.md, "Status:
 * what D shows near departure"). C's versions show the generator's seat map with seats "open right now",
 * its fleet ages and assigned airframe, and, near departure, sounds timed to its forecast. D shows only
 * what is real or general:
 *  - Best seat: where to sit, with no seat map (no seat-map feed is connected).
 *  - Aircraft: C's section with the fleet box replaced: the airline's own published average age for
 *    the type (its 10-K), else no age.
 *  - Sounds: C's section, given a distance at which it shows no flight-specific timing.
 */

/** "Over the wing, where bumps are felt least" */
export function dSeatTeaser(): string {
  return "Over the wing, where bumps are felt least";
}

export function DSeatSection(props: SectionProps) {
  const { aircraft } = props.flight;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex gap-3 rounded-2xl bg-calm-50/70 p-4 ring-1 ring-inset ring-calm-100">
        <Armchair aria-hidden className="mt-0.5 size-4 shrink-0 text-calm-600" />
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-snug text-ink-700">A seat over the wing</p>
          <p className="mt-1 text-[13px] leading-snug text-ink-500">
            The wing sits near the plane&rsquo;s centre, its steadiest point, so seats beside it feel bumps least. The
            further back from the wing, the more a bump is felt; the very back rows feel it most.
          </p>
        </div>
      </div>
      <ul className="flex flex-col gap-2 text-[13px] leading-snug text-ink-700">
        <li>
          <span className="font-semibold">Window or aisle.</span> A window lets you see the horizon, which many people
          find settling; an aisle lets you stand and stretch more easily.
        </li>
        <li>
          <span className="font-semibold">On the {aircraft.model}.</span>{" "}
          The over-wing rows sit roughly in the middle of the economy cabin; most airlines&rsquo; seat maps draw the
          wing, so you can find them when you choose a seat.
        </li>
      </ul>
      <p className="text-xs leading-snug text-ink-500">
        Which seats are open, and the row numbers, are up to the airline: choose when you book or check in.
      </p>
    </div>
  );
}

/** The airline's published fleet age for the type, or a plain line when it publishes none. */
function FleetBox({ flight, age }: { flight: Flight; age: FleetAge | null }) {
  return (
    <div className="rounded-2xl bg-canvas/70 px-3.5 py-3 ring-1 ring-inset ring-line/70">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Fleet age</div>
      {age ? (
        <>
          <div className="mt-1 text-[15px] font-bold leading-snug text-ink-900">
            {possessive(flight.airline.name)} {age.type}s: average{" "}
            <span className="whitespace-nowrap tabular-nums">{yearsText(age.avgYears)} old</span>
          </div>
          <div className="mt-0.5 text-xs leading-snug text-ink-500">
            {age.count} aircraft on {age.asOf} · {age.source}
          </div>
          <BenchmarkLine benchmark="fleetAgeYears" value={age.avgYears} className="mt-1.5" />
        </>
      ) : (
        <p className="mt-1 text-[13px] leading-snug text-ink-700">
          We don&rsquo;t have {possessive(flight.airline.name)} own figure for this type yet, so no age is shown.
        </p>
      )}
      <div className="mt-1.5 text-xs leading-snug text-ink-500">
        Upkeep matters more than age: every airliner follows its maintenance programme, with more structural checks as it ages.
      </div>
    </div>
  );
}

export function DAircraftSection(props: SectionProps) {
  const age = fleetAgeFor(props.flight.airline.code, props.flight.aircraft);
  return <AircraftSection {...props} fleet={<FleetBox flight={props.flight} age={age} />} />;
}

/** "Airbus A321neo · narrow-body · fleet average 2.0 years" (the airline's figure), else without the age. */
export function dAircraftTeaser(flight: Flight): string {
  const { aircraft } = flight;
  const age = fleetAgeFor(flight.airline.code, aircraft);
  const base = `${aircraft.listedAs ?? aircraft.fullName} · ${aircraft.bodyType}-body`;
  return age ? `${base} · fleet average ${yearsText(age.avgYears)}` : base;
}

/** Version C's sounds, at a distance where they are general (no timing from a generated forecast). */
export function DSoundsSection(props: SectionProps) {
  return <SoundsSection {...props} ctx={{ ...props.ctx, daysUntil: dSectionDays(props.ctx.daysUntil) }} />;
}

export function dSoundsTeaser(flight: Flight, ctx: SectionContext): string {
  return soundsTeaser(flight, { ...ctx, daysUntil: dSectionDays(ctx.daysUntil) });
}
