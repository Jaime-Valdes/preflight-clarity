"use client";

import { ShieldCheck } from "lucide-react";
import { createContext, useContext } from "react";
import { ON_TIME_DEFINITION, onTimeMissing, onTimeSource, type AirlineOnTime } from "@preflight/shared/onTime";
import type { Flight, SectionProps } from "@preflight/shared/types";
import { BenchmarkLine } from "@/components/c/flight/BenchmarkLine";
import { BlockLabel } from "@/components/dashboard/trust/BlockLabel";
import { MeterBar } from "@/components/dashboard/trust/MeterBar";

/*
 * Version D's airline section under "More detail" (docs/REAL_DATA.md, "Status: what D shows near
 * departure"): only what is true of the airline, never a score.
 *  - Who oversees it: the regulator and, for a US airline, the FAA's rules for scheduled airlines
 *    (14 CFR Part 121), which every US scheduled passenger airline, mainline or regional, flies under.
 *  - On time: the US DOT's figures ("Status: airline on-time from BTS"), or a plain line where there are none.
 * Version C's section also shows a safety score, a comfort score, a cabin-crew rating, legroom, seat width
 * and amenities: the generator's or unsourced, so D leaves them out. The flight page provides the on-time
 * record through the context, so the section body stays one module-level component (FlightSections keeps its state).
 */

/** The flight's on-time record as the flight page looked it up (null: the day came without figures). */
export const DOnTimeContext = createContext<AirlineOnTime | null>(null);

export function DAirlineSection(props: SectionProps) {
  const record = useContext(DOnTimeContext);
  return (
    <div className="flex flex-col gap-4">
      <OversightBlock flight={props.flight} />
      <DOnTimeBlock flight={props.flight} record={record} />
    </div>
  );
}

/** "Flies under FAA oversight": what the airline's regulator is, in plain words. */
export function oversightFacts(flight: Flight): { main: string; sub: string } {
  const { regulator } = flight.crew;
  if (flight.airline.country === "US" && regulator === "FAA") {
    return {
      main: "Flies under FAA oversight",
      sub: "Like every US scheduled airline, it holds an FAA air carrier certificate and follows the FAA’s rules for scheduled airlines (14 CFR Part 121): training, rest, maintenance and inspections.",
    };
  }
  const name = regulator.trim() || "the national aviation authority";
  return {
    main: /^the /i.test(name) ? `Overseen by ${name}` : `Overseen by the ${name}`,
    sub: "Its national aviation authority certifies the airline and oversees its training, maintenance and inspections.",
  };
}

function OversightBlock({ flight }: { flight: Flight }) {
  const facts = oversightFacts(flight);
  return (
    <div>
      <BlockLabel>Oversight</BlockLabel>
      <div className="mt-2 flex gap-3 rounded-2xl bg-calm-50/70 p-4 ring-1 ring-inset ring-calm-100">
        <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-calm-600" />
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-snug text-ink-700">{facts.main}</p>
          <p className="mt-1 text-xs leading-snug text-ink-500">{facts.sub}</p>
        </div>
      </div>
    </div>
  );
}

function DOnTimeBlock({ flight, record }: { flight: SectionProps["flight"]; record: AirlineOnTime | null }) {
  if (!record || record.network === null) {
    const missing = onTimeMissing(record);
    return (
      <div>
        <BlockLabel>On-time arrivals</BlockLabel>
        <div className="mt-2 rounded-2xl bg-canvas/70 p-4 ring-1 ring-inset ring-line/70">
          <p className="text-sm font-semibold leading-snug text-ink-700">{missing.main}</p>
          <p className="mt-1 text-xs leading-snug text-ink-500">{missing.sub}.</p>
        </div>
      </div>
    );
  }
  return (
    <div>
      <BlockLabel>On-time arrivals</BlockLabel>
      <div className="mt-2 flex flex-col gap-3 rounded-2xl bg-canvas/70 p-4 ring-1 ring-inset ring-line/70">
        <MeterBar
          label={`Across the airline’s flights · ${record.period}`}
          value={record.network}
          hint={<BenchmarkLine benchmark="onTimePct" value={record.network} against={record.industry} />}
        />
        {record.route !== null ? (
          <MeterBar
            label={`On this route · ${flight.origin.code} → ${flight.destination.code} · ${record.period}`}
            value={record.route}
            hint={<BenchmarkLine benchmark="onTimePct" value={record.route} against={record.industry} />}
          />
        ) : null}
        <p className="text-xs leading-snug text-ink-500">
          {ON_TIME_DEFINITION} The US industry average counts every reporting airline&rsquo;s flights over the same months.
        </p>
        <p className="text-xs leading-snug text-ink-500">{onTimeSource(record.period)}</p>
      </div>
    </div>
  );
}
