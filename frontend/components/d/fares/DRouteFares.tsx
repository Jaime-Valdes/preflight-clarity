"use client";

import { ArrowUpRight, Receipt } from "lucide-react";
import { formatShortDate } from "@preflight/shared/dates";
import {
  FARE_BAND_DEFINITION,
  fareBandFor,
  fareBandSource,
  fareBandWords,
  fareRangeText,
  FARE_WINDOW_WORDS,
  fareWindowFor,
  recentFareFlight,
  type RecentFare,
  type RouteFares,
} from "@preflight/shared/fares";
import { D_LINK, D_PILL_OUTLINE } from "@/components/d/brand/buttons";
import { track } from "@/lib/analytics";
import { cn } from "@/lib/cn";

/*
 * Version D's real fares (docs/REAL_DATA.md, "Status: fares"): what travellers paid on the route (the US DOT's ticket
 * survey, the middle half for the visitor's booking window) and the lowest fare Aviasales users found lately for the
 * day, with a link to search it there. Never a live price, and the flights' own prices stay labelled illustrative.
 * The results page shows the compact strip; the flight page the card in its fare column.
 */

type Placement = "results" | "flight";

interface Props {
  fares: RouteFares | null;
  daysUntil: number;
  origin: string;
  destination: string;
  placement: Placement;
  /** The flight page's flight ("AA 117"): the recent fare is said to be this flight's when it is. */
  flightNumber?: string;
  className?: string;
}

/** "Sun, Nov 29" → "Nov 29". */
function shortDay(iso: string): string {
  return formatShortDate(iso).replace(/^[A-Za-z]{3}, /, "");
}

function recentWords(recent: RecentFare, flightNumber: string | undefined): string {
  const found = recent.foundOn ? `, found ${shortDay(recent.foundOn)}` : "";
  if (flightNumber && recentFareFlight(recent) === flightNumber) return `This flight was seen at $${recent.price} on Aviasales${found}.`;
  return `The lowest fare seen lately for this day was $${recent.price}, on ${recentFareFlight(recent)}${found}.`;
}

/** The outbound link: a new tab, marked sponsored (it carries our partner id), counted. */
function AviasalesLink({ href, placement, fares, daysUntil, origin, destination, className, children }: {
  href: string;
  placement: Placement;
  fares: RouteFares;
  daysUntil: number;
  origin: string;
  destination: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="sponsored noopener noreferrer"
      className={className}
      onClick={() =>
        track("d_fare_link", {
          placement,
          origin,
          destination,
          days_until: daysUntil,
          recent_fare: fares.recent ? fares.recent.price : null,
          fare_band: fareBandFor(fares, daysUntil) !== null,
        })
      }
    >
      {children}
    </a>
  );
}

export function DRouteFares({ fares, daysUntil, origin, destination, placement, flightNumber, className }: Props) {
  if (!fares) return null;
  const band = fareBandFor(fares, daysUntil);
  const recent = fares.recent;
  const link = recent?.link ?? fares.search;
  if (!band && !recent && !link) return null;
  const linkProps = { placement, fares, daysUntil, origin, destination };

  if (placement === "results") {
    return (
      <div
        className={cn(
          "mt-2 flex items-start gap-2.5 rounded-2xl bg-surface px-4 py-3 text-[13px] leading-snug text-ink-soft shadow-soft",
          className,
        )}
      >
        <Receipt aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-mute" />
        <div className="min-w-0">
          {band ? (
            <p>
              Typical fare <strong className="font-bold text-ink tabular-nums">{fareRangeText(band)}</strong> one way: what half of
              travellers paid booking {FARE_WINDOW_WORDS[fareWindowFor(daysUntil)]}.{" "}
              <span className="text-ink-mute">US DOT ticket survey.</span>
            </p>
          ) : null}
          {recent || link ? (
            <p className={band ? "mt-1" : undefined}>
              {recent ? (
                <>
                  Seen on Aviasales{recent.foundOn ? ` ${shortDay(recent.foundOn)}` : " lately"}:{" "}
                  <strong className="font-bold text-ink tabular-nums">${recent.price}</strong> on {recentFareFlight(recent)}.{" "}
                </>
              ) : null}
              {link ? (
                <AviasalesLink href={link} {...linkProps} className={cn(D_LINK, "inline-flex items-center gap-0.5 font-bold")}>
                  Check fares on Aviasales
                  <ArrowUpRight aria-hidden className="size-3.5" strokeWidth={2.5} />
                  <span className="sr-only"> (opens in a new tab)</span>
                </AviasalesLink>
              ) : null}
              {link ? <span className="text-ink-mute"> We may earn a commission.</span> : null}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <section aria-labelledby="d-route-fares-title" className={cn("rounded-[24px] bg-surface p-5 shadow-soft", className)}>
      <h2 id="d-route-fares-title" className="text-[12px] font-bold uppercase tracking-[0.08em] text-ink-mute">
        What this route costs
      </h2>
      {band ? (
        <>
          <p className="mt-2 flex items-baseline gap-2">
            <span className="text-[24px] font-extrabold leading-none tracking-[-0.01em] text-ink tabular-nums">{fareRangeText(band)}</span>
            <span className="text-[13px] text-ink-mute">one way</span>
          </p>
          <p className="mt-2 text-[14px] leading-relaxed text-ink-soft">{fareBandWords(fares, band, daysUntil)}</p>
          <p className="mt-1.5 text-xs leading-snug text-ink-mute" title={FARE_BAND_DEFINITION}>
            {fareBandSource(fares, band)}. Taxes included; award tickets left out.
          </p>
        </>
      ) : null}
      {recent ? (
        <p className={cn("text-[14px] leading-relaxed text-ink-soft", band ? "mt-4 border-t border-ink/10 pt-4" : "mt-2")}>
          {recentWords(recent, flightNumber)}
        </p>
      ) : null}
      {link ? (
        <>
          <AviasalesLink href={link} {...linkProps} className={cn(D_PILL_OUTLINE, "mt-4 h-11 w-full px-5 text-[15px]")}>
            Check fares on Aviasales
            <ArrowUpRight aria-hidden className="size-4" strokeWidth={2.5} />
            <span className="sr-only"> (opens in a new tab)</span>
          </AviasalesLink>
          <p className="mt-2 text-xs leading-snug text-ink-mute">
            Opens Aviasales, a fare search site. We may earn a commission if you book there. Each flight’s price on this page is illustrative.
          </p>
        </>
      ) : null}
    </section>
  );
}
