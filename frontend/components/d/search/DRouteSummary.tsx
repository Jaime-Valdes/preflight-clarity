"use client";

import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import type { RouteSummary } from "@preflight/shared/dayCompare";
import { D_LINK } from "@/components/d/brand/buttons";
import { cn } from "@/lib/cn";

/**
 * What the route is usually like this month, said once above version D's flights (docs/ITERATION_3.md), with the
 * measured figure and where it comes from; then what sets today's flights apart, or that they look about the
 * same. "The numbers" opens the figures behind it. The words come from shared/src/dayCompare.ts (summary).
 */
export function DRouteSummary({ summary, className }: { summary: RouteSummary; className?: string }) {
  const titleId = useId();
  const numbersId = useId();
  const [open, setOpen] = useState(false);
  const hasNumbers = summary.numbers.length > 0;
  return (
    <section aria-labelledby={titleId} className={cn("rounded-[24px] bg-surface px-4 pb-2 pt-3.5 shadow-soft sm:px-5", className)}>
      <h2 id={titleId} className="text-[12px] font-bold uppercase tracking-[0.08em] text-ink-mute">
        {summary.title}
      </h2>
      {summary.headline ? <p className="mt-1 text-balance text-[17px] font-extrabold leading-snug tracking-tight text-ink">{summary.headline}</p> : null}
      <p className="mt-1 text-[13px] leading-snug text-ink-soft">{summary.basis}</p>
      {summary.today ? <p className="mt-2 border-t-2 border-ink/10 pt-2 text-[14px] leading-snug text-ink">{summary.today}</p> : null}
      {hasNumbers ? (
        <>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={numbersId}
            onClick={() => setOpen((v) => !v)}
            className={cn(D_LINK, "inline-flex min-h-11 items-center gap-1 rounded-full text-[14px]")}
          >
            The numbers
            <ChevronDown aria-hidden className={cn("size-4", open && "rotate-180")} />
          </button>
          <div id={numbersId} hidden={!open} className="pb-2">
            <dl className="grid gap-1.5 text-[13px] leading-snug">
              {summary.numbers.map((n) => (
                <div key={n.label} className="grid gap-0.5 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:gap-3">
                  <dt className="font-semibold text-ink">{n.label}</dt>
                  <dd className="text-ink-soft tabular-nums">{n.value}</dd>
                </div>
              ))}
            </dl>
            {summary.source ? <p className="mt-2 text-xs leading-snug text-ink-mute">{summary.source}</p> : null}
          </div>
        </>
      ) : (
        <div className="pb-1.5" />
      )}
    </section>
  );
}
