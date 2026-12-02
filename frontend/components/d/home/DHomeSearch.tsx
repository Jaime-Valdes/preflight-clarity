"use client";

import { ArrowRight, Sparkles } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { getAirport } from "@preflight/shared/airports";
import { formatShortDate, formatTime12 } from "@preflight/shared/dates";
import { displayAircraftName } from "@preflight/shared/aircraft";
import { compareDay, compareForYou, shownDifferences, smoothestForYou, type DayComparison } from "@preflight/shared/dayCompare";
import { RATING_CATEGORIES, rateFlight } from "@preflight/shared/ratings";
import type { RouteHistoryDay } from "@preflight/shared/routeHistory";
import { fareAt, type FlightOption } from "@preflight/shared/search";
import { AirlineMark } from "@/components/c/common/AirlineMark";
import { daysToDeparture } from "@/components/c/common/availability";
import type { SearchDraft } from "@/components/c/search/query";
import { SearchForm } from "@/components/c/search/SearchForm";
import { campaignParams } from "@/components/c/search/view";
import { useFlightSource, useHrefs } from "@/components/c/shell/ToolContext";
import { scheduleAttribution } from "@/components/d/brand/attribution";
import { CategoryIcon } from "@/components/d/brand/CategoryIcon";
import { track } from "@/lib/analytics";
import { formatFare } from "@/lib/c/format";
import type { RouteDay } from "@/lib/c/model";
import { dDefaultSearchDate, EXAMPLE_ROUTES, exampleDate } from "@/lib/d/landing";
import { cheapestFare, priceDeltaText, ratingsByKey } from "@/lib/d/view";
import { useRouteDay } from "@/lib/flights/store";
import { useTodayISO } from "@/lib/hooks";

type Campaign = Record<string, string | undefined>;

/**
 * The /d landing's search block (landing v3, lib/d/landing.ts): the search form on a paper card, three
 * one-tap example routes under it, and one sample flight from the first example's day, so a visitor sees
 * what a result looks like before searching. Everything needs today's date (the form's range, the
 * example day), so quiet bars of the same size hold the place until it is known on the client. Campaign
 * tags in the link that opened the page (utm_*) travel on to the results, as on the old home.
 */
export function DHomeSearch() {
  return (
    <Suspense fallback={<Skeleton />}>
      <DHomeSearchClient />
    </Suspense>
  );
}

function DHomeSearchClient() {
  const params = useSearchParams();
  const today = useTodayISO();
  const campaign = useMemo(() => campaignParams(params), [params]);
  if (!today) return <Skeleton />;
  return <Ready today={today} campaign={campaign} />;
}

/** The paper card the form sits on (also a seat for the companion cloud). */
const CARD = "rounded-[24px] bg-surface p-4 shadow-soft sm:p-6";

function Ready({ today, campaign }: { today: string; campaign: Campaign }) {
  const [draft, setDraft] = useState<SearchDraft>(() => ({ origin: "", destination: "", date: dDefaultSearchDate(today) }));
  const date = exampleDate(today);
  return (
    <div className="flex flex-col gap-5">
      {/* It holds the airport suggestion lists, so it is never transformed, lifted or revealed. */}
      <div data-cloud-seat className={CARD}>
        <SearchForm idPrefix="home" today={today} draft={draft} onDraftChange={setDraft} carry={campaign} />
      </div>
      <ExampleRoutes date={date} campaign={campaign} />
      <SampleFlight today={today} date={date} campaign={campaign} />
    </div>
  );
}

function ExampleRoutes({ date, campaign }: { date: string; campaign: Campaign }) {
  const hrefs = useHrefs();
  return (
    <section aria-labelledby="d-examples-title">
      <h2 id="d-examples-title" className="text-[13px] font-bold text-ink-700">
        Or try an example <span className="font-normal text-ink-500">· {formatShortDate(date)}</span>
      </h2>
      <ul className="mt-2 grid grid-cols-3 gap-2">
        {EXAMPLE_ROUTES.map(([from, to], i) => {
          const origin = getAirport(from);
          const destination = getAirport(to);
          if (!origin || !destination) return null;
          return (
            <li key={`${from}-${to}`} className="min-w-0">
              <Link
                href={hrefs.search({ origin: from, destination: to, date }, campaign)}
                onClick={() => {
                  // A tapped example is a search too: d_search as the form sends it, marked "example", plus its own event.
                  track("d_search", { origin: from, destination: to, date, from: "example" });
                  track("d_example_route", { origin: from, destination: to, date, position: i + 1 });
                }}
                className="flex h-full min-h-14 flex-col justify-center rounded-2xl bg-surface px-3 py-2 shadow-soft transition-colors hover:bg-canvas"
              >
                <span className="flex items-center gap-1 text-[13px] font-bold tracking-wide text-ink-900">
                  {from}
                  <ArrowRight aria-hidden className="size-3.5 shrink-0 text-ink-500" />
                  <span className="sr-only"> to </span>
                  {to}
                </span>
                <span className="mt-0.5 truncate text-xs leading-snug text-ink-500">{destination.city}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The sample: the day's first flight in the real "For you" order for the usual priorities (the results page's own
 * compareDay, compareForYou and smoothestForYou, so it can't drift from what the results show) that has at least one
 * reason on its card, so the first impression is a real advantage rather than a neutral line. Null with no such flight.
 */
function pickSample(
  options: readonly FlightOption[],
  today: string,
  history: RouteHistoryDay | null,
  date: string,
  daysUntil: number,
): { option: FlightOption; day: DayComparison; marked: boolean } | null {
  if (options.length === 0) return null;
  const day = compareDay(options, ratingsByKey(options, today, history), history, date);
  const order = RATING_CATEGORIES;
  const sorted = [...options].sort(
    (a, b) => compareForYou(day.byKey.get(a.key), day.byKey.get(b.key), order) || fareAt(a, daysUntil) - fareAt(b, daysUntil) || a.flight.departTime.localeCompare(b.flight.departTime),
  );
  const option = sorted.find((o) => shownDifferences(day.byKey.get(o.key), order).length > 0);
  if (!option) return null;
  return { option, day, marked: smoothestForYou(options.map((o) => o.key), day, order).has(option.key) };
}

/**
 * One real result from the first example route's day, in the results card's design (docs/ITERATION_3.md): who and
 * how much, the times, the "Smoothest overall" mark when it has it, and its reasons, as the results list shows them.
 * The same day store as the results page, so tapping it opens a page that is already loaded, and the day costs
 * nothing extra. Nothing shows while the day loads or when no flight has a reason.
 */
function SampleFlight({ today, date, campaign }: { today: string; date: string; campaign: Campaign }) {
  const hrefs = useHrefs();
  const [from, to] = EXAMPLE_ROUTES[0];
  const routeDay: RouteDay = useMemo(() => ({ origin: from, destination: to, date }), [from, to, date]);
  const source = useFlightSource();
  const { provider, routeHistory } = useRouteDay(routeDay);
  useEffect(() => {
    source.ensure(routeDay);
  }, [routeDay, source]);
  const options = useMemo(() => {
    try {
      return source.searchFlights(routeDay)?.options ?? null;
    } catch {
      return [];
    }
  }, [routeDay, source]);
  const daysUntil = daysToDeparture(today, date);
  const sample = useMemo(() => (options ? pickSample(options, today, routeHistory, date, daysUntil) : null), [options, today, routeHistory, date, daysUntil]);

  if (options === null) return <SampleSkeleton />;
  if (!sample) return null;

  const { option, day, marked } = sample;
  const { flight } = option;
  const comparison = day.byKey.get(option.key);
  const reasons = shownDifferences(comparison, RATING_CATEGORIES);
  const cruise = rateFlight({ option, today, history: routeHistory }).find((r) => r.category === "cruise");
  const fare = fareAt(option, daysUntil);
  const delta = priceDeltaText(fare, cheapestFare(options, daysUntil));
  const origin = getAirport(from);
  const destination = getAirport(to);

  return (
    <section aria-labelledby="d-sample-title">
      <h2 id="d-sample-title" className="text-[13px] font-bold text-ink-700">
        What you&rsquo;ll see <span className="font-normal text-ink-500">· a sample result</span>
      </h2>
      <Link
        href={hrefs.search(routeDay, campaign)}
        onClick={() => {
          track("d_search", { origin: from, destination: to, date, from: "sample" });
          track("d_sample_flight", { origin: from, destination: to, date, tier: cruise?.tier ?? null, differences: reasons.map((r) => r.kind).join(","), smoothest_for_you: marked });
        }}
        className="d-lift mt-2 block rounded-[24px] bg-surface px-4 pb-3 pt-[13px] shadow-soft"
      >
        <div className="flex items-start gap-3">
          <AirlineMark code={flight.airline.code} />
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-bold leading-snug text-ink">
              {flight.airline.name}
              <span className="sr-only">
                , {origin?.city ?? from} to {destination?.city ?? to}
              </span>
            </p>
            <p className="mt-0.5 text-[13px] leading-snug text-ink-mute">
              <span className="tabular-nums">{flight.flightNumber}</span> · {displayAircraftName(flight.aircraft)}
            </p>
          </div>
          <p className="shrink-0 text-right">
            <span className="block text-[20px] font-extrabold leading-none text-ink tabular-nums">{formatFare(fare)}</span>
            <span className="mt-1 block text-[12px] text-ink-mute tabular-nums">{delta}</span>
          </p>
        </div>
        <p className="mt-2 flex flex-wrap items-baseline gap-x-2 text-ink">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[15px] font-bold tabular-nums">
            {formatTime12(flight.departTime)}
            <ArrowRight aria-hidden className="size-3.5 text-ink-mute" strokeWidth={2.5} />
            <span className="sr-only"> to </span>
            {formatTime12(flight.arriveTime)}
          </span>
          <span className="whitespace-nowrap text-[12px] text-ink-mute">
            {from}–{to} · {formatShortDate(date)}
          </span>
        </p>
        <div className="mt-2">
          {marked ? (
            <p className="mb-1 flex items-center gap-1.5 text-[13px] font-bold leading-tight text-leaf-ink">
              <Sparkles aria-hidden className="size-3.5 shrink-0" strokeWidth={2.5} />
              Smoothest overall
            </p>
          ) : null}
          <ul className="flex flex-col gap-1">
            {reasons.map((d) => (
              <li key={d.kind} className="flex items-start gap-2 text-[14px] leading-snug text-ink">
                <CategoryIcon category={d.category} size="sm" className="mt-0.5" />
                <span>{d.text}</span>
              </li>
            ))}
          </ul>
        </div>
        <span className="mt-2 inline-flex items-center gap-1 text-[13px] font-semibold text-ink-700">
          See all {options.length} flights
          <ArrowRight aria-hidden className="size-3.5" />
        </span>
      </Link>
      <p className="mt-1.5 text-xs text-ink-500">Sample · {scheduleAttribution(provider)}</p>
    </section>
  );
}

function SampleSkeleton() {
  return (
    <div aria-hidden>
      <div className="h-5 w-48 rounded-full bg-canvas" />
      <div className="mt-2 h-[188px] rounded-[24px] bg-surface/70" />
    </div>
  );
}

/** The block's shape in quiet bars, until today's date is known. */
function Skeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-5">
      <div className={CARD}>
        <div className="@container">
          <div className="grid grid-cols-1 gap-4 @min-[52rem]:grid-cols-[1fr_3rem_1fr_12.5rem_10rem] @min-[52rem]:gap-3">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className={i === 1 ? "hidden @min-[52rem]:block" : undefined}>
                {i === 1 ? (
                  <div className="mt-[26px] size-12 rounded-full bg-canvas" />
                ) : (
                  <>
                    <div className="mb-1.5 h-[19.5px] w-12 rounded-full bg-canvas" />
                    <div className="h-12 rounded-2xl bg-canvas" />
                    {i === 3 ? <div className="mt-1.5 h-5 w-40 rounded-full bg-canvas" /> : null}
                  </>
                )}
              </div>
            ))}
            <div className="@min-[52rem]:pt-[26px]">
              <div className="h-14 rounded-full bg-line/70 @min-[52rem]:h-12" />
            </div>
          </div>
        </div>
      </div>
      <div>
        <div className="h-5 w-40 rounded-full bg-canvas" />
        <div className="mt-2 grid grid-cols-3 gap-2">
          {EXAMPLE_ROUTES.map(([from, to]) => (
            <div key={`${from}-${to}`} className="h-14 rounded-2xl bg-surface/70" />
          ))}
        </div>
      </div>
      <SampleSkeleton />
    </div>
  );
}
