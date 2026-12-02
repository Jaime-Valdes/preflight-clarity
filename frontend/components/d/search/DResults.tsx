"use client";

import { ArrowRight, ChevronDown, Info, MapPin, SlidersHorizontal, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useOptimistic,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from "react";
import { getAirport } from "@preflight/shared/airports";
import { compareDay, shownDifferences, smoothestWhy } from "@preflight/shared/dayCompare";
import { CATEGORY_LABELS, orderByPriorities, type Rating } from "@preflight/shared/ratings";
import type { FlightOption, SearchResults as DayResults } from "@preflight/shared/search";
import { availabilityAt, daysToDeparture, hasLeft } from "@/components/c/common/availability";
import { Sheet } from "@/components/c/common/Sheet";
import { InterestCard } from "@/components/c/interest/InterestCard";
import { DateStrip } from "@/components/c/search/DateStrip";
import { Filters } from "@/components/c/search/Filters";
import { checkQuery, issueMessage, type QueryCheck, type SearchDraft } from "@/components/c/search/query";
import { airportSwapNote, nearbyRoutes, routeHasNoNonstops, sameArea } from "@/components/c/search/routes";
import { SearchForm } from "@/components/c/search/SearchForm";
import { SearchSummary } from "@/components/c/search/SearchSummary";
import { SortTabs } from "@/components/c/search/SortTabs";
import { airlineName, buildFacets, campaignParams, type Facets, type ResultsView } from "@/components/c/search/view";
import { keepClearOfTray } from "@/components/c/shell/CompareTray";
import { useFlightSource, useHrefs } from "@/components/c/shell/ToolContext";
import { scheduleAttribution } from "@/components/d/brand/attribution";
import { D_LINK, D_PILL_OUTLINE, D_PILL_PRIMARY } from "@/components/d/brand/buttons";
import { DRouteFares } from "@/components/d/fares/DRouteFares";
import { CloudMascot } from "@/components/d/brand/CloudMascot";
import { CATEGORY_SHORT } from "@/components/d/ratings/tone";
import { DLoading } from "@/components/d/brand/Loading";
import { cloudReact } from "@/components/d/cloud/react";
import { animateOnce } from "@/components/d/motion/motion";
import { flyFromTray, flyToTray } from "@/components/d/motion/tray";
import { track } from "@/lib/analytics";
import { useCompareList } from "@/lib/c/compare-store";
import { formatFare, formatMinutes12 } from "@/lib/c/format";
import { itemId, type CompareItem, type RouteDay } from "@/lib/c/model";
import { usePriorities, type Priorities } from "@/lib/d/priorities";
import type { FlightSource } from "@/lib/flights/source";
import { useRouteDay } from "@/lib/flights/store";
import {
  applyDView,
  cheapestFare,
  D_SORT_KEYS,
  D_SORT_LABELS,
  D_SORT_ORDER_TEXT,
  dActiveFilterCount,
  dResultsHref,
  dWithoutFilters,
  parseDView,
  ratingsByKey,
  type DResultsView,
  type DSortKey,
} from "@/lib/d/view";
import { useNowMs, useTodayISO } from "@/lib/hooks";
import { cn } from "@/lib/cn";
import { FlightDayPackPopIn } from "@/components/d/offer/FlightDayPackOffer";
import { PrioritiesTuner, TUNE_TITLE_ID, type TuneClose } from "@/components/d/setup/PrioritiesSetup";
import { markSearched } from "@/lib/d/landing";
import { DResultCard } from "./DResultCard";
import { DRouteSummary } from "./DRouteSummary";
import { carryFor, signupContext, smoothestForYou } from "./marks";
import { usePopOnChange } from "./usePopOnChange";

type Params = ReturnType<typeof useSearchParams>;

/**
 * /d/search — results for one route and day in version D (docs/ITERATION_2.md):
 * version C's time-aware search with the flights rated in plain words for what
 * matters to this visitor, sorted "For you" by default. Reads the query string
 * (inside the page's <Suspense>), shows the skeleton until today's date is
 * known on the client, then either the results or a calm message with the
 * search form (the same checks and wording as version C). Only from, to, date
 * and the sort / filter parameters are read; anything else in the link
 * (utm_* tags and the like) is ignored here and kept on the page's own links.
 */
export function DResults() {
  const params = useSearchParams();
  const today = useTodayISO();
  if (!today) return <DLoading />;
  const check = checkQuery(params, today);
  if (!check.day) return <InvalidSearch key={params.toString()} check={check} today={today} params={params} />;
  return <Results day={check.day} params={params} today={today} />;
}

function dayKey(day: RouteDay): string {
  return `${day.origin}.${day.destination}.${day.date}`;
}

function parseDayKey(key: string): RouteDay | null {
  const [origin, destination, date] = key.split(".");
  return origin && destination && date ? { origin, destination, date } : null;
}

type Search = { status: "loading" } | { status: "ready"; results: DayResults } | { status: "error"; error: unknown };

/** The day's flights through the tool's source: loading until the store has the day (the generator never waits). */
function runSearch(day: RouteDay, source: FlightSource): Search {
  try {
    const results = source.searchFlights(day);
    return results ? { status: "ready", results } : { status: "loading" };
  } catch (error) {
    return { status: "error", error };
  }
}

const NO_OPTIONS: readonly FlightOption[] = [];
const NO_RATINGS: readonly Rating[] = [];

/** Ids that clearing or removing a filter sends focus to (never <body>). */
const FILTERS_TITLE_ID = "d-filters-title";
const FILTERS_BUTTON_ID = "d-filters-button";
const COUNT_ID = "d-results-count";
const ORDER_ID = "d-results-order";

/** Opens a sheet; Back/forward (a different page under it) closes it again. */
function useSheetState(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const close = () => setOpen(false);
    window.addEventListener("popstate", close);
    return () => window.removeEventListener("popstate", close);
  }, []);
  return [open, setOpen];
}

function Results({ day, params, today }: { day: RouteDay; params: Params; today: string }) {
  const router = useRouter();
  const compare = useCompareList();
  const priorities = usePriorities();
  const [, startTransition] = useTransition();
  const [filtersOpen, setFiltersOpen] = useSheetState();
  // "Change what matters to you" (landing v3): the priorities, on the back of the "Rated for you" card.
  const [tuneOpen, setTuneOpen] = useState(false);
  const nowMs = useNowMs();
  // The waitlist pop-up waits for a first search (components/d/offer/DInterestPopup.tsx): this is one.
  useEffect(() => {
    markSearched();
  }, []);
  // Where focus goes once a filter change has rendered (the control used may be gone).
  const focusNext = useRef<string | null>(null);
  const { origin, destination, date } = day;
  // Time-aware (docs/FEASIBILITY.md): the ratings use the route's history weeks out and the
  // flight's own forecast within 2 days; the only thing the page itself needs to know is
  // whether that forecast exists (for the compare event) and whether the airframe is assigned.
  const daysUntil = daysToDeparture(today, date);
  const avail = availabilityAt(today, date);
  const scores = avail.turbulence;
  // Campaign tags in the link stay on this page's own links (filters, nearby dates).
  const campaign = useMemo(() => campaignParams(params), [params]);

  // The day through the store (docs/REAL_DATA.md): loaded once per session, the same snapshot every D page reads.
  const source = useFlightSource();
  const { provider, served, routeHistory, listings, fares } = useRouteDay({ origin, destination, date });
  const search = useMemo(() => runSearch({ origin, destination, date }, source), [origin, destination, date, source]);
  useEffect(() => {
    source.ensure({ origin, destination, date });
  }, [origin, destination, date, source]);
  const loading = search.status === "loading";
  const ready = search.status === "ready";
  // The date strip arrives with the page: the deferred value starts as the day itself, so the seven days are
  // links in the first frame. (Started empty, the first fill was a deferred commit, and React holds those until
  // the page transition has played: a second of grey tiles on every arrival.) After that it is deferred as
  // before: on an urgent change of day the strip keeps the previous days until the new ones are worked out.
  // The strip never loads the other days (docs/REAL_DATA.md): a tile the store has not seen says so until it is opened.
  const stripDay = parseDayKey(useDeferredValue(dayKey(day)));

  const dayOptions = ready ? search.results.options : NO_OPTIONS;
  // Flights that have already left (today, in their origin's time) aren't offered: no fare, no
  // Compare. Sorting, filters, the ratings and the counts only see the flights still to leave.
  const mayHaveLeft = daysUntil <= 1;
  const options = useMemo(
    () => (mayHaveLeft ? dayOptions.filter((o) => !hasLeft(o.flight, nowMs)) : dayOptions),
    [dayOptions, mayHaveLeft, nowMs],
  );
  const leftCount = dayOptions.length - options.length;
  const dayWord = date === today ? "today" : "this day";
  // Fares are today's (fareAt: the booking lead time moves them), so the facets, the sort and the
  // price cap all take the days until departure.
  const facets = useMemo(() => buildFacets(options, daysUntil), [options, daysUntil]);
  // While the day loads there are no bounds to trim a link's limits against: the view keeps them as written.
  const bounds = loading ? undefined : facets.bounds;
  const urlView = useMemo(() => parseDView(params, scores, bounds), [params, scores, bounds]);
  // Sort and filters live in the URL; the optimistic copy shows a change on this frame while the URL catches up.
  const [view, setOptimisticView] = useOptimistic(urlView);
  // Every flight's four ratings, once per day (deterministic: the same flight and date always rate the same).
  const ratings = useMemo(() => ratingsByKey(options, today, routeHistory), [options, today, routeHistory]);
  const { order } = priorities;
  // How the day's flights compare (docs/ITERATION_3.md): what sets each apart, the route summary, all about the same.
  const dayCompare = useMemo(() => compareDay(options, ratings, routeHistory, date), [options, ratings, routeHistory, date]);
  const shown = useMemo(() => applyDView(options, view, daysUntil, order, dayCompare), [options, view, daysUntil, order, dayCompare]);
  // "+$42 vs cheapest" is against the day's cheapest flight, whatever the filters — the same number the
  // flight page and the choice event use, so it never moves as filters come and go.
  const cheapest = useMemo(() => cheapestFare(options, daysUntil), [options, daysUntil]);
  const smoothest = useMemo(() => smoothestForYou(shown, dayCompare, order), [shown, dayCompare, order]);
  const shownKeys = useMemo(() => shown.map((o) => o.key), [shown]);
  const filterCount = dActiveFilterCount(view);
  const total = options.length;
  // No flights this day: is it the day, or does nobody fly this route nonstop at all? A provider that
  // knows says so (served); the generator's day falls back to its own rule about the route.
  const routeEmpty = useMemo(
    () => ready && dayOptions.length === 0 && (served === false || (provider === "generator" && routeHasNoNonstops({ origin, destination, date }))),
    [ready, dayOptions.length, served, provider, origin, destination, date],
  );
  const swapNote = airportSwapNote(day, dayOptions);
  // A new search from this page (Change, Swap, a route with nonstops) keeps the link's campaign tags too.
  const carry = { ...campaign, ...carryFor(view) };
  // The compare tray shows the visitor's flights in this order (flights whose day has passed are not in it).
  const trayIds = compare.items.filter((i) => i.date >= today).map(itemId);

  // What the list is showing: the day, the sort and the filters, as one string. When the list arrives its cards
  // rise one after another (60 ms apart, as before). Once any of the three has changed, the cards are re-dealt
  // instead: no card has an entrance of its own any more (a re-ordered card would replay it, and only the cards
  // that happened to move would), and the whole list settles once, as one piece, so no flight goes first.
  const deal = dResultsHref(day, view, campaign);
  const [dealShown, setDealShown] = useState(deal);
  const [redeals, setRedeals] = useState(0);
  if (dealShown !== deal) {
    setDealShown(deal);
    setRedeals(redeals + 1);
  }
  const listRef = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    if (redeals > 0) animateOnce(listRef.current, "settle");
  }, [redeals]);
  // The number on the Filters button pops when it changes, never when it merely arrives with the page.
  const [countPop, countPopped] = usePopOnChange(filterCount);

  const searchError = search.status === "error" ? search.error : null;
  useEffect(() => {
    if (searchError !== null) console.error(searchError);
  }, [searchError]);

  useEffect(() => {
    const id = focusNext.current;
    const target = id ? document.getElementById(id) : null;
    if (target) {
      focusNext.current = null;
      target.focus();
    }
  });

  function changeView(next: DResultsView, focusId?: string) {
    if (focusId) focusNext.current = focusId;
    track("d_results_view", {
      sort: next.sort,
      dep_from: next.filters.depFrom,
      dep_to: next.filters.depTo,
      max_price: next.filters.maxPrice,
      airlines: next.filters.airlines.join(","),
      wide: next.filters.wide,
      listings,
      // From iteration 3: the day's flights look about the same for smoothness (the route summary says so).
      all_same: dayCompare.allSame,
    });
    startTransition(() => {
      setOptimisticView(next);
      router.replace(dResultsHref(day, next, campaign), { scroll: false });
    });
  }

  const changeFilters = (filters: ResultsView, focusId?: string) => changeView({ ...view, filters }, focusId);
  const changeSort = (sort: DSortKey) => {
    track("d_sort", { sort, from: "tabs" });
    changeView({ ...view, sort });
  };
  const clearFilters = (focusId?: string) => changeView(dWithoutFilters(view), focusId);
  // D's sorts don't depend on the day's forecast, so the same view serves every nearby date.
  const hrefFor = (d: string) => dResultsHref({ ...day, date: d }, view, campaign);

  if (loading) {
    // The mascot in place of the list while the day loads; the strip's tiles load alongside and fill in.
    return (
      <div className="flex flex-col gap-4 sm:gap-5">
        <SearchSummary day={day} today={today} carry={carry} />
        <PrioritiesStrip priorities={priorities} open={tuneOpen} onOpenChange={setTuneOpen} />
        <DateStrip day={day} stripDay={stripDay} today={today} nowMs={nowMs} hrefFor={hrefFor} showScores={false} />
        <DLoading />
      </div>
    );
  }

  if (routeEmpty) {
    return (
      <div className="flex flex-col gap-4 sm:gap-5">
        <SearchSummary day={day} today={today} carry={carry} />
        <p role="status" className="sr-only">
          No nonstop flights on this route
        </p>
        <NoNonstops day={day} carry={carry} />
        <InterestCard placement="d_results" context={signupContext(day, 0)} className="mt-2" />
      </div>
    );
  }

  const countText =
    total === 0
      ? leftCount > 0
        ? `No more nonstop flights ${dayWord}`
        : "No nonstop flights this day"
      : `${shown.length === total ? total : `${shown.length} of ${total}`} nonstop ${total === 1 ? "flight" : "flights"} · prices are illustrative`;

  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <SearchSummary day={day} today={today} carry={carry} />

      <PrioritiesStrip priorities={priorities} open={tuneOpen} onOpenChange={setTuneOpen} />

      <DateStrip day={day} stripDay={stripDay} today={today} nowMs={nowMs} hrefFor={hrefFor} showScores={false} />

      <div className="lg:grid lg:grid-cols-[15.5rem_minmax(0,1fr)] xl:grid-cols-[17rem_minmax(0,1fr)] lg:items-start lg:gap-6">
        <aside
          aria-labelledby={FILTERS_TITLE_ID}
          className="hidden rounded-[24px] bg-surface p-5 shadow-soft lg:sticky lg:top-4 lg:block lg:max-h-[calc(100dvh-6.5rem)] lg:overflow-y-auto lg:overscroll-contain"
        >
          <div className="mb-4 flex min-h-11 items-center justify-between gap-3">
            <h2 id={FILTERS_TITLE_ID} tabIndex={-1} className="rounded-md text-[17px] font-extrabold tracking-tight text-ink">
              Filters
            </h2>
            {filterCount > 0 ? (
              <button
                type="button"
                onClick={() => clearFilters(FILTERS_TITLE_ID)}
                className={cn(D_LINK, "-mr-2 h-11 rounded-full px-3 text-sm")}
              >
                Clear all
              </button>
            ) : null}
          </div>
          <Filters idPrefix="side" facets={facets} view={view.filters} onChange={(f) => changeFilters(f)} hideScoreFilter />
        </aside>

        <section aria-labelledby="d-flights-title" className="min-w-0">
          <h2 id="d-flights-title" className="sr-only">
            Flights
          </h2>

          {ready && total > 0 ? <DRouteSummary summary={dayCompare.summary} className="mb-4" /> : null}

          <SortTabs keys={D_SORT_KEYS} labels={D_SORT_LABELS} value={view.sort} onChange={changeSort} />

          <div className="mt-2 flex min-h-11 items-center justify-between gap-3 lg:min-h-0">
            <div className="min-w-0">
              <p id={COUNT_ID} role="status" tabIndex={-1} className="rounded-md text-sm leading-snug text-ink-500">
                {countText}
              </p>
              {ready ? <p className="mt-0.5 text-xs leading-snug text-ink-500">{scheduleAttribution(provider)}</p> : null}
              {leftCount > 0 && total > 0 ? (
                <p className="mt-0.5 text-xs leading-snug text-ink-500">
                  <span className="tabular-nums">{leftCount}</span> earlier {leftCount === 1 ? "flight has" : "flights have"}{" "}
                  left {dayWord}
                </p>
              ) : null}
            </div>
            <button
              id={FILTERS_BUTTON_ID}
              type="button"
              onClick={() => setFiltersOpen(true)}
              aria-haspopup="dialog"
              className={cn(D_PILL_OUTLINE, "h-11 shrink-0 px-4 text-sm lg:hidden")}
            >
              <SlidersHorizontal aria-hidden className="size-4" strokeWidth={2.25} />
              Filters
              {filterCount > 0 ? (
                <>
                  {/* How many filters are on is the state of a control, so it is royal (like the header's compare count). */}
                  <span
                    key={filterCount}
                    aria-hidden
                    onAnimationEnd={countPopped}
                    className={cn(
                      "inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-royal px-1.5 text-[11px] font-bold text-white tabular-nums",
                      countPop && "d-pop",
                    )}
                  >
                    {filterCount}
                  </span>
                  <span className="sr-only">({filterCount} on)</span>
                </>
              ) : null}
            </button>
          </div>

          {ready && total > 0 ? <DRouteFares fares={fares} daysUntil={daysUntil} origin={origin} destination={destination} placement="results" /> : null}

          {swapNote ? (
            <p className="mt-2 flex items-start gap-2 rounded-2xl bg-breeze-50/70 px-3.5 py-2.5 text-[13px] leading-snug text-ink-700 ring-1 ring-inset ring-breeze-100">
              <MapPin aria-hidden className="mt-0.5 size-4 shrink-0 text-breeze-700" />
              <span>{swapNote}</span>
            </p>
          ) : null}

          {filterCount > 0 ? (
            <ActiveFilters
              view={view.filters}
              facets={facets}
              onChange={changeFilters}
              onClear={() => clearFilters(FILTERS_BUTTON_ID)}
              lastFocusId={FILTERS_BUTTON_ID}
              className="mt-1 lg:hidden"
            />
          ) : null}

          {/* Room for the companion cloud, which perches on a card's top edge: 30 px (32 px from 640 px) clear above the
              first card, whatever sits there (the count line, the Filters button, a note, the filter chips), and 24 px
              between cards. */}
          <div className="mt-[30px] sm:mt-8">
            {search.status === "error" ? (
              <Notice
                title="These flights couldn’t be put together"
                text="Something went wrong building this day’s illustrative flights. Try a nearby date or another route."
              />
            ) : total === 0 && leftCount > 0 ? (
              <Notice
                title={`The last nonstop flight ${dayWord} has left`}
                text="Pick a later date above, or change the search."
              />
            ) : total === 0 ? (
              <Notice
                title="No nonstop flights this day"
                text="Pick a nearby date above, or change the search."
              />
            ) : shown.length === 0 ? (
              <Notice
                title="No flights match these filters"
                text={`There ${total === 1 ? "is 1 nonstop flight" : `are ${total} nonstop flights`} this day. Clear a filter or two to see more.`}
                action={
                  <button
                    type="button"
                    onClick={() => clearFilters(COUNT_ID)}
                    className={cn(D_PILL_PRIMARY, "mt-5 h-14 w-full px-6 text-[17px] sm:w-auto sm:min-w-[14rem]")}
                  >
                    Clear filters
                  </button>
                }
              />
            ) : (
              <>
                <ol ref={listRef} aria-label="Flights" aria-describedby={ORDER_ID} className="flex flex-col gap-5 sm:gap-6">
                  {shown.map((option, index) => {
                    // The flight's own airports: a long flight "from LGA" leaves from JFK, and is one flight either way.
                    const item: CompareItem = {
                      origin: option.flight.origin.code,
                      destination: option.flight.destination.code,
                      date,
                      key: option.key,
                    };
                    const id = itemId(item);
                    const inCompare = compare.has(id);
                    return (
                      <li
                        key={option.key}
                        className={redeals === 0 ? "animate-d-rise" : undefined}
                        style={{ animationDelay: `${Math.min(index, 8) * 60}ms` }}
                      >
                        <DResultCard
                          option={option}
                          item={item}
                          daysUntil={daysUntil}
                          ratings={orderByPriorities(ratings.get(option.key) ?? NO_RATINGS, order)}
                          comparison={dayCompare.byKey.get(option.key)}
                          differences={shownDifferences(dayCompare.byKey.get(option.key), order)}
                          smoothestWhy={smoothest.has(option.key) ? smoothestWhy(option.key, shownKeys, dayCompare, order, priorities.chosen) : null}
                          cheapest={cheapest}
                          smoothestForYou={smoothest.has(option.key)}
                          chosen={priorities.chosen}
                          campaign={campaign}
                          airframe={avail.airframe}
                          position={index + 1}
                          inCompare={inCompare}
                          compareLocked={compare.isFull && !inCompare}
                          onToggleCompare={(control) => {
                            track("d_compare_toggle", { from: "results", added: !inCompare, key: item.key, has_scores: scores });
                            // Removing: the small plane leaves the flight's chip in the tray for this button, so it is
                            // sent off while the chip is still there to be measured.
                            if (inCompare) flyFromTray(trayIds.indexOf(id), control);
                            const changed = compare.toggle(item);
                            keepClearOfTray(control);
                            if (!changed) return;
                            // Adding: the mirror image, from this button to the chip the tray has just gained.
                            if (!inCompare) flyToTray(control);
                            // "Noted": the same beam and nod for adding and for removing, and for every flight.
                            cloudReact("noted");
                          }}
                        />
                      </li>
                    );
                  })}
                </ol>
                <p id={ORDER_ID} className="mt-4 text-xs leading-snug text-ink-500">
                  {D_SORT_ORDER_TEXT[view.sort]}
                </p>
              </>
            )}
          </div>
        </section>
      </div>

      {/* After the day's flights (docs/INTEREST.md). In flow, so the sticky tray never covers its button. */}
      <InterestCard placement="d_results" context={signupContext(day, total)} className="mt-2" />

      {/* The Flight Day Pack's pop-in (docs/FLIGHT_DAY_PACK.md): 5 s after the first scroll of the flights, fixed over
          the list from the right. The same panel for every search; it is told only which search this is. */}
      <FlightDayPackPopIn context={`results:${origin}.${destination}.${date}`} ready={ready && shown.length > 0} />

      {filtersOpen ? (
        <Sheet
          title="Filters"
          onClose={() => setFiltersOpen(false)}
          footer={
            <>
              {/* The page's own status line is inert behind the sheet; this one speaks while it's open. */}
              <p role="status" className={cn("text-center text-[13px] text-ink-500", shown.length === 0 && "mb-2.5")}>
                {shown.length === 0 ? (
                  "No flights match these filters."
                ) : (
                  <span className="sr-only">
                    {shown.length} of {total} flights match.
                  </span>
                )}
              </p>
              <div className="flex items-center gap-2">
                {/* aria-disabled, not disabled: focus stays on it after clearing (a disabled button drops it to <body>). */}
                <button
                  type="button"
                  onClick={() => {
                    if (filterCount > 0) clearFilters();
                  }}
                  aria-disabled={filterCount === 0 || undefined}
                  className="h-12 shrink-0 rounded-full px-4 text-sm font-semibold text-ink-700 transition-colors hover:bg-line/50 aria-disabled:cursor-default aria-disabled:text-ink-300 aria-disabled:hover:bg-transparent"
                >
                  Clear all
                </button>
                <button
                  type="button"
                  onClick={() => setFiltersOpen(false)}
                  className="h-12 flex-1 rounded-full bg-night-900 px-5 text-[15px] font-semibold text-white shadow-lift transition-colors hover:bg-night-800 active:bg-night-950"
                >
                  {shown.length === 0 ? "Close" : `Show ${shown.length} ${shown.length === 1 ? "flight" : "flights"}`}
                </button>
              </div>
            </>
          }
        >
          <Filters idPrefix="sheet" facets={facets} view={view.filters} onChange={(f) => changeFilters(f)} hideScoreFilter className="pt-2" />
        </Sheet>
      ) : null}
    </div>
  );
}

/**
 * What the flights are rated for, above the cards: a two-sided card. The front has a heading, the
 * visitor's order from the home's setup as a numbered list (one priority a line, gold coins like the
 * setup's ranked tiles; sky discs before anything is ranked) and the way to change it. That link
 * turns the card over to the ranking question (PrioritiesTuner) and saving or closing turns it back,
 * so changing the order never pushes the flights down: both sides share one grid cell and the card is
 * as tall as the taller side. The side facing away is inert. Without motion the sides simply swap.
 */
function PrioritiesStrip({ priorities, open, onOpenChange }: { priorities: Priorities; open: boolean; onOpenChange: (open: boolean) => void }) {
  const panelId = "d-tune-panel";
  // A fresh question each time the card turns over (the order as saved, nothing half-tapped from last time).
  const [round, setRound] = useState(0);
  function openTuner() {
    track("d_tune_open", { chosen_before: priorities.chosen });
    setRound((n) => n + 1);
    onOpenChange(true);
    // The heading on the back, so a keyboard or screen reader visitor turns over with the card.
    window.requestAnimationFrame(() => document.getElementById(TUNE_TITLE_ID)?.focus({ preventScroll: true }));
  }
  function closed(how: TuneClose) {
    track("d_tune_close", { how });
    onOpenChange(false);
    // Back to the control that opened it, so a keyboard visitor lands where they were.
    window.requestAnimationFrame(() => document.getElementById("d-tune-button")?.focus({ preventScroll: true }));
  }
  const { chosen, order } = priorities;
  const headingId = "d-rated-for";
  // Phones (iteration 3): one line until it is opened, so the first flight sits higher on the screen. The card
  // opens in full when the line is tapped, and stays open while its back (the tuner) is showing.
  const [expanded, setExpanded] = useState(false);
  const full = expanded || open;
  return (
    <>
      {full ? null : (
        <button
          type="button"
          aria-expanded={false}
          aria-controls="d-rated-card"
          onClick={() => setExpanded(true)}
          className="flex min-h-12 w-full items-center gap-2.5 rounded-[20px] bg-surface py-1.5 pl-3 pr-4 text-left shadow-soft sm:hidden"
        >
          <CloudMascot data-cloud-home className="w-8 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-[14px] leading-snug">
            <span className="font-extrabold text-ink">{chosen ? "Rated for you" : "Rated in the usual order"}:</span>{" "}
            <span className="text-ink-soft">{order.map((c) => CATEGORY_SHORT[c]).join(" · ")}</span>
          </span>
          <ChevronDown aria-hidden className="size-4 shrink-0 text-ink" />
          <span className="sr-only">Show what the flights are rated for</span>
        </button>
      )}
    {/* The wrapper hides the card on phones until it is opened: the flip's own display (d-results.css) outranks a utility. */}
    <div id="d-rated-card" className={full ? undefined : "max-sm:hidden"}>
    <div className="d-results-flip" data-turned={open ? "" : undefined}>
      <div className="d-results-flip-card">
        <section
          aria-labelledby={headingId}
          inert={open}
          className="d-results-face flex items-start gap-3 rounded-[20px] bg-surface pb-1 pl-4 pr-5 pt-3.5 shadow-soft"
        >
          <CloudMascot data-cloud-home className="w-10 shrink-0 sm:w-11" />
          <div className="flex min-w-0 flex-col self-stretch">
            <h2 id={headingId} className="text-[17px] font-extrabold leading-tight tracking-tight text-ink sm:text-[18px]">
              {chosen ? "Rated for you" : "Rated in the usual order"}
            </h2>
            <p className="mt-0.5 text-[13px] leading-snug text-ink-mute">
              {chosen ? "Every flight is rated in your order:" : "Every flight is rated in this order:"}
            </p>
            <ol className="mt-2 grid gap-1">
              {order.map((category, i) => (
                <li key={category} className="flex items-center gap-2.5">
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-6 shrink-0 items-center justify-center rounded-full text-[13px] font-extrabold tabular-nums text-ink",
                      chosen ? "d-home-coin" : "bg-sky",
                    )}
                  >
                    {i + 1}
                  </span>
                  <span className="text-[15px] font-bold leading-snug text-ink">
                    <span className="sr-only">{i + 1}. </span>
                    {CATEGORY_LABELS[category]}
                  </span>
                </li>
              ))}
            </ol>
            {/* At the foot of the side, so a front shorter than the back keeps its spare room above the link. */}
            <button
              id="d-tune-button"
              type="button"
              aria-expanded={open}
              aria-controls={panelId}
              onClick={openTuner}
              className={cn(D_LINK, "mt-auto inline-flex min-h-11 items-center self-start text-left text-[14px]")}
            >
              {chosen ? "Change what matters to you" : "Tune this to what worries you most"}
            </button>
          </div>
        </section>
        <div
          id={panelId}
          inert={!open}
          data-cloud-seat={open ? "" : undefined}
          className="d-results-face d-results-face-back rounded-[20px] bg-surface px-4 pb-2.5 pt-3.5 shadow-soft sm:px-5"
        >
          <PrioritiesTuner key={round} onClose={closed} />
        </div>
      </div>
    </div>
    </div>
    </>
  );
}

/** An empty state: the mascot, one bold line, one quiet line, and (sometimes) one way on. */
function Notice({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return (
    <div className="animate-d-rise flex flex-col items-center rounded-[24px] bg-surface px-5 pb-8 pt-7 text-center shadow-soft">
      <CloudMascot data-cloud-stage className="w-24" />
      <p className="mt-2 text-balance text-[20px] font-extrabold leading-snug tracking-tight text-ink">{title}</p>
      <p className="mt-1.5 max-w-[42ch] text-[15px] leading-relaxed text-ink-soft">{text}</p>
      {action}
    </div>
  );
}

/**
 * A route no airline flies nonstop: say so calmly and offer nearby routes that
 * have flights (when there are some) — version C's wording and suggestions
 * (routes.ts). Two airports in one metro area get their own sentence.
 */
function NoNonstops({ day, carry }: { day: RouteDay; carry: Record<string, string | undefined> }) {
  const hrefs = useHrefs();
  const { origin: from, destination: to, date } = day;
  const suggestions = useMemo(() => nearbyRoutes({ origin: from, destination: to, date }), [from, to, date]);
  const area = useMemo(() => sameArea({ origin: from, destination: to, date }), [from, to, date]);
  const origin = getAirport(day.origin);
  const destination = getAirport(day.destination);
  const city = (code: string) => getAirport(code)?.city ?? code;
  return (
    <section
      aria-labelledby="d-no-nonstops"
      className="animate-d-rise flex flex-col items-center rounded-[24px] bg-surface px-5 pb-8 pt-7 text-center shadow-soft sm:px-8"
    >
      <CloudMascot data-cloud-stage className="w-24" />
      <h2 id="d-no-nonstops" className="mt-2 text-balance text-[20px] font-extrabold leading-snug tracking-tight text-ink">
        {area ? "No flights between these airports" : "No nonstop flights on this route"}
      </h2>
      <p className="mt-1.5 max-w-[48ch] text-[15px] leading-relaxed text-ink-soft">
        {area ? (
          <>
            {day.origin} and {day.destination} are{" "}
            {area.city ? `both in ${area.city}` : `only about ${Math.round(area.km / 1.609)} miles apart`} — there are no
            flights between them.
          </>
        ) : (
          <>
            No airline flies {origin?.city ?? day.origin} ({day.origin}) to {destination?.city ?? day.destination} (
            {day.destination}) without a stop, and this tool only shows nonstop flights.
            {suggestions.length ? " Try a nearby major airport:" : null}
          </>
        )}
      </p>
      {suggestions.length ? (
        <ul className="mt-4 grid w-full max-w-xl gap-2 text-left sm:grid-cols-2">
          {suggestions.map((route) => (
            <li key={`${route.origin}-${route.destination}`} className="min-w-0">
              <Link
                href={hrefs.search(route, carry)}
                className="d-chip flex min-h-14 items-center justify-between gap-3 rounded-2xl bg-canvas/70 px-4 py-2 hover:bg-canvas"
              >
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 text-[13px] font-bold tracking-wide text-ink">
                    {route.origin}
                    <ArrowRight aria-hidden className="size-3.5 shrink-0 text-ink-mute" />
                    <span className="sr-only"> to </span>
                    {route.destination}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-ink-mute">
                    {city(route.origin)} – {city(route.destination)}
                  </span>
                </span>
                <ArrowRight aria-hidden className="size-4 shrink-0 text-ink" />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-4 flex max-w-[48ch] items-start justify-center gap-1.5 text-xs leading-relaxed text-ink-mute">
        <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>{suggestions.length ? "Or use “Change” above to pick another route." : "Use “Change” above to pick another route."}</span>
      </p>
    </section>
  );
}

function chipId(key: string): string {
  return `d-filter-chip-${key}`;
}

/**
 * The filters that are on, as chips a tap removes (phones — the sidebar shows them in place). A filter that is on is
 * a selection, so the chips wear the selected look's colours: royal on its palest tint.
 */
function ActiveFilters({
  view,
  facets,
  onChange,
  onClear,
  lastFocusId,
  className,
}: {
  view: ResultsView;
  facets: Facets;
  /** `focusId`: where focus goes once the chip is gone. */
  onChange: (view: ResultsView, focusId: string) => void;
  onClear: () => void;
  /** Where focus goes when the last chip goes. */
  lastFocusId: string;
  className?: string;
}) {
  const chips: Array<{ key: string; label: string; next: ResultsView }> = [
    ...(view.depFrom !== null ? [{ key: "dep-from", label: `From ${formatMinutes12(view.depFrom)}`, next: { ...view, depFrom: null } }] : []),
    ...(view.depTo !== null ? [{ key: "dep-to", label: `Until ${formatMinutes12(view.depTo)}`, next: { ...view, depTo: null } }] : []),
    ...(view.maxPrice !== null ? [{ key: "max-price", label: `Up to ${formatFare(view.maxPrice)}`, next: { ...view, maxPrice: null } }] : []),
    ...view.airlines.map((code) => ({
      key: `airline-${code}`,
      label: airlineName(code, facets),
      next: { ...view, airlines: view.airlines.filter((x) => x !== code) },
    })),
    ...(view.wide ? [{ key: "wide", label: "Wide-body only", next: { ...view, wide: false } }] : []),
  ];
  return (
    <ul aria-label="Filters on" className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {chips.map((chip, index) => (
        <li key={chip.key}>
          <button
            id={chipId(chip.key)}
            type="button"
            onClick={() => {
              // The chip that takes its place (or the one before it); with none left, the Filters button.
              const next = chips[index + 1] ?? chips[index - 1];
              onChange(chip.next, next ? chipId(next.key) : lastFocusId);
            }}
            aria-label={`Remove filter: ${chip.label}`}
            className="d-results-chip relative inline-flex h-9 items-center gap-1 rounded-full bg-royal-100 pl-3 pr-2 text-[13px] font-bold text-royal ring-1 ring-inset ring-royal/35 before:absolute before:inset-x-0 before:-inset-y-1 before:content-['']"
          >
            {chip.label}
            <X aria-hidden className="size-3.5" />
          </button>
        </li>
      ))}
      <li>
        <button
          type="button"
          onClick={onClear}
          className={cn(D_LINK, "relative h-9 rounded-full px-2.5 text-[13px] before:absolute before:inset-x-0 before:-inset-y-1 before:content-['']")}
        >
          Clear all
        </button>
      </li>
    </ul>
  );
}

/** A search link that can't be shown: the same calm messages as version C, with the form to fix it. */
function InvalidSearch({ check, today, params }: { check: QueryCheck; today: string; params: Params }) {
  const [draft, setDraft] = useState<SearchDraft>(check.draft);
  const message = issueMessage(check.issue ?? "empty", check.raw, today);
  // No day yet, so no forecast distance: only the sort is carried, and "For you" counts as the default.
  const view = parseDView(params, true);
  return (
    <div className="flex flex-col gap-4 sm:gap-5">
      <section
        aria-labelledby="d-search-title"
        className="animate-d-rise rounded-[24px] bg-surface p-5 shadow-soft sm:p-7"
      >
        <div className="flex items-start gap-4">
          <CloudMascot data-cloud-stage className="w-16 shrink-0 sm:w-20" />
          <div className="min-w-0">
            <h1 id="d-search-title" className="text-balance text-[22px] font-extrabold leading-snug tracking-tight text-ink sm:text-[26px]">
              {message.title}
            </h1>
            <p className="mt-1.5 max-w-[60ch] text-[15px] leading-relaxed text-ink-soft">{message.text}</p>
          </div>
        </div>
        <div className="mt-5 border-t-2 border-dashed border-slate/50 pt-5">
          <SearchForm
            idPrefix="fix"
            today={today}
            draft={draft}
            onDraftChange={setDraft}
            carry={{ ...campaignParams(params), ...carryFor(view) }}
            showHints={check.issue !== "empty"}
          />
        </div>
      </section>
      <InterestCard placement="d_results" context="" className="mt-2" />
    </div>
  );
}
