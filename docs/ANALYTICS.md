# Analytics (PostHog)

Product analytics for the study (A/B) and version C: funnels, user paths and session replay.
Implemented in `frontend/lib/analytics.ts` (+ `AnalyticsProvider` in the root layout). It is **off
unless `NEXT_PUBLIC_POSTHOG_KEY` is set**, so local runs and forks send nothing. Events go through
the same-origin `/ingest` proxy (`next.config.ts`), so ad blockers don't drop them.

## What is and isn't sent

- Sent: pageviews (every URL change), clicks (autocapture), the events below, and session recordings
  (replays). Visitors are anonymous: one random id per browser, no person profiles.
- Team tests are flagged, never recorded: a study session opened with `?test=1`, and any browser in
  the tools' test mode (`frontend/lib/testMode.ts`: `?test=1` on a /c or /d page, kept while the
  tester keeps going and ended after 30 idle minutes, PostHog's own session timeout), sends its
  events with `is_test = true` and no replay (`disable_session_recording`, or the recording is
  stopped the moment the flag is seen). Until 2026-11-07 the tools' flag was per tab, so a link
  opened in a new tab lost it, and test runs were recorded like anyone else's.
- **Never sent**: names, emails (the sign-up form included), survey answers (the rating sliders are masked in replays, and every
  input is masked), or anything from the session record. The research data stays in Supabase.
- The team results page (`/results`) prints names, emails and answers as plain text, and PostHog starts
  there too (the provider is in the root layout). Its root carries PostHog's `ph-no-capture` class, so
  the whole page is blanked in replays and its clicks are left out of autocapture; only the pageview is
  sent. Keep that class on `ResultsDashboard`'s root if the page is restructured.

## Events

| Event | When | Properties |
| --- | --- | --- |
| `study_step` | each study screen reached (incl. on reload) | `step` (welcome, pre, preFlying, setup, preparing, dashboard, post, postParts, postHabits, debrief; `preDetails` until 2026-10-24, when its screen was folded into `setup`), `step_index` |
| `c_search` | a version C search is submitted, or a popular route is tapped on the home | `origin`, `destination`, `date`, `from` (form, popular; absent before 2026-10-28) |
| `c_results_view` | sort or filters change on results | `sort`, `dep_from`, `dep_to` (departure window as local minutes after midnight, e.g. 390 = 6:30 AM; null when not set), `max_price`, `airlines` (comma list), `wide`, `min_score` |
| `c_score_sheet` | the "How the smoothness score works" sheet is opened from a result card | `from`, `key`, `score` |
| `c_flight_view` | a flight page is shown | `key`, `origin`, `destination`, `days_until`, `has_scores`, `smoothness_score` (null until the forecast is out), `price` (the illustrative fare at that lead time), `is_cheapest` / `is_smoothest` (among that day's results; `is_smoothest` null without scores), `position` (1-based place in the results list it was opened from via `?pos=`; null from other-flights, compare or a shared link) |
| `c_compare_toggle` | a flight is added to / removed from compare | `from` (results, flight, other_flights), `added`, `key`, `has_scores` |
| `c_compare_view` | the compare page is shown | `flights`, `from_link` |
| `dashboard_section_open` | a participant expands a dashboard section (not a section that only comes back into view on a flight switch or a reload) | `section` (turbulence, aircraft, seat, airline, pilot, weather, sounds, compare, alerts), `variant` |
| `score_factors_open` | the "What goes into this score" panel under the smoothness score is expanded | `variant` |
| `interest_cta_view` | the "notify me when it's live" card scrolls into view (once per page view; study placements count a view when 40% of the card is on screen, versions C and D from the first visible pixel) | `source` (study, c, d), `placement` (dashboard, debrief, c_home, c_results, c_flight, c_compare, d_home, d_results, d_flight, d_compare; `d_popup` from 2026-11-19, when D's waitlist dialog opens) |
| `interest_signup` | a sign-up is submitted successfully | `source`, `placement`, `interview` (ticked the interview box), `is_test` |
| `interest_dismiss` | "No thanks" (or Escape) on version D's waitlist dialog (from 2026-11-19) | `placement` (d_popup) |
| `d_setup` | the priorities are answered. Until landing v3 (2026-11-27) the setup step on the /d home; from v3 the "Tune this to what worries you most" panel on the results page | `completed` (false = skipped), `order` ("cruise,takeoff_landing,aircraft,space" — the four categories, most important first), `changed` (an earlier answer was replaced), `from` ("results"; from v3 only — absent means the old home step) |
| `d_tune_open` | landing v3: "Tune this to what worries you most" (or "Change what matters to you") is opened from the "Rated for you" card on the results page | `chosen_before` (the visitor had ranked their priorities before) |
| `d_tune_close` | landing v3: the tune panel closes | `how` (done = saved an order, skip = "Skip for now", close = the ✕ or the control tapped again, nothing saved) |
| `d_example_route` | landing v3: one of the three example routes under the /d search is tapped (it also sends `d_search` with `from: "example"`) | `origin`, `destination`, `date` (the first Friday at least 7 days out), `position` (1–3) |
| `d_sample_flight` | landing v3: the sample flight card on /d is tapped (it also sends `d_search` with `from: "sample"`) | `origin`, `destination`, `date`, `tier` (the sample flight's cruise rating; until 2026-12-02 the one the card showed, since then the card shows the flight's reasons instead), from the iteration 3 follow-up `differences` (the reasons it shows, as on `d_flight_view`), `difference_basis` (as on `d_flight_view`) and `smoothest_for_you`. The sample shows no fare from then |
| `d_search`, `d_results_view`, `d_compare_toggle`, `d_compare_view` | version D's counterparts of the `c_*` events above (same properties; `has_scores` is always false from 2026-12-03, as on `d_flight_view`; `d_results_view` has no `min_score`, D has no score filter; from 2026-11-28 it also carries `listings`, as on `d_day_loaded`; from iteration 3 (docs/ITERATION_3.md) also `all_same`: true when none of the day's flights is clearly smoother or less smooth than another at cruise or takeoff & landing, so the route summary says they look about the same; from the iteration 3 follow-up `max_price` is always null: D has no highest-fare filter, and an old `?max_price` link is ignored). `d_results_view` fires on a sort or filter change, not when the list first loads, so read `day_all_same` on `d_flight_view` for every visit that opens a flight. `d_search`'s `from` is form, popular (the old home's eight routes, until v3), example or sample (from v3) | |
| `d_sort` | a sort tab is picked on /d/search | `sort` (foryou, fastest, departure; also cheapest until the iteration 3 follow-up, which removed per-flight fares and the Cheapest tab: an old `?sort=cheapest` link now opens For you), `from` |
| `d_rating_open` | a rating's detail sheet is opened (the numbers and "how this is worked out") | `category` (cruise, takeoff_landing, aircraft, space), `tier`, `basis` (history, forecast, aircraft, cabin), `from` (results, flight, compare) |
| `d_flight_view` | a /d flight page is shown | `key`, `origin`, `destination`, `days_until`, `has_scores` (whether the flight's own forecast is shown; always false from 2026-12-03: D rates every flight from the measured history at every horizon until a real forecast feed is connected, docs/REAL_DATA.md "Status: what D shows near departure"; before that it was true within 2 days, when the generator's forecast was shown), `price`, `is_cheapest`, `position`, `price_rank`, `dollars_over_cheapest` (the four price properties are always null from the iteration 3 follow-up: D shows no per-flight fares until real ones exist, docs/ITERATION_3.md, Part C option b; before it they were the illustrative fare's), `cruise_tier`, `takeoff_landing_tier`, `aircraft_tier`, `space_tier`, `listings` (from 2026-11-28: real or illustrative, for the searched day the page's flights come from); from iteration 3 the flight's standing among the day's flights for this visitor (shared/src/dayCompare.ts): `differences` (the reasons its results card shows, comma-separated, in the visitor's order of priorities, at most three: cruise_time, takeoff_time, landing_time, takeoff_landing_time, wide_body, single_aisle, roomier_seat, quieter, roomier_quieter; "" when it shows none. Before the iteration 3 follow-up at most two, and bigger_jet, which no longer occurs: it became single_aisle), from the follow-up `difference_basis` (what decided each of those reasons, comma-separated in the same order: completely_smooth = the share of flights with not a single bump at that time of day, against the day's other times — every *_time reason; aircraft_class; seat_and_noise. The share with no more than light bumps never decides a reason: it is about the same at almost every time of day), `caveat` (from the follow-up: a takeoff, cruise or landing time clearly less often completely smooth than the day's other times counts against the flight — it ranks lower and can't be marked, and its Why? panel says "Not marked: … more often completely smooth at other times of day"; the card itself never shows it), `smooth_rank` (1 = best on the For you score among the day's flights still to leave, ties share it; null when the flight has left), `smooth_rank_of` (how many), `smoothest_for_you` (it carries the mark among all the day's flights), `day_all_same` |
| `d_day_loaded` | from 2026-11-28: a route-day's flights arrive on a /d page (results, flight or compare), once per route-day per tab (`frontend/lib/flights/store.ts`). It counts how often visitors see the real schedule | `origin`, `destination`, `date`, `days_until`, `flights` (how many that day), `listings` (real = AeroDataBox's schedule; illustrative = the generated timetable stands in), `illustrative_why` (null when real; else no_api, budget = the server's hourly allowance of AeroDataBox calls is spent, rate_limited, provider_error = AeroDataBox could not answer, its monthly quota included, timeout, network, bad_answer, no_flights = AeroDataBox had no flights for that day, not_built, api_generator = the API has no provider set); from 2026-11-30 also `fare_band` (the route has a typical-fare band for the visitor's booking window, US DOT ticket survey) and `recent_fare` (Aviasales has a fare seen lately for the day) |
| `d_fare_link` | from 2026-11-30: "Check fares on Aviasales" is tapped, in the fare strip on the results page or the "What this route costs" card on a flight page (an affiliate link; it opens Aviasales in a new tab) | `placement` (results, flight), `origin`, `destination`, `days_until`, `recent_fare` (the dollars of the fare seen lately for the day, or null), `fare_band` |
| `d_flight_chosen` | "I'd pick this flight" on a /d flight or compare page (recorded only; nothing is booked) | `key`, `origin`, `destination`, `date`, `days_until`, `cruise_tier`, `takeoff_landing_tier`, `aircraft_tier`, `space_tier`, `price`, `price_rank` (1 = cheapest that day), `dollars_over_cheapest` (all three always null from the iteration 3 follow-up, as on `d_flight_view`), `position` (place in the results list it was opened from, null elsewhere), `from` (flight, compare), `priorities` (the visitor's order), `chosen` (false when the pick is withdrawn), `replaced_key` (the pick this one replaced on the same route and day, else null — count one pick per route and day by taking the last event per browser); from iteration 3 also `differences`, `smooth_rank`, `smooth_rank_of`, `smoothest_for_you`, `day_all_same`, and from the follow-up `difference_basis` and `caveat`, as on `d_flight_view`. The question the team is asking: do people pick a smoother flight over a cheaper one? Until the follow-up, compare `price_rank` / `dollars_over_cheapest` against the tiers, broken down by `priorities` (those prices were illustrative); from iteration 3 the sharper cut is `smooth_rank` against `price_rank`. With no per-flight fares from the follow-up, the price side of that question waits for real fares (Duffel, docs/ITERATION_3.md); meanwhile read `smooth_rank` and `smoothest_for_you` against `priorities` and `day_all_same`. |
| `d_addon_view` | the Flight Day Pack offer (docs/FLIGHT_DAY_PACK.md) is seen, once per placement per tab session, never while a page transition covers it. Iteration 1: the card at least half on screen. From iteration 2 (2026-11-19): the results pop-in when it has finished sliding (reduced motion: fading) in, not when its 5-second timer starts; the after-pick dialog when it opens | `placement` (after_pick, results), `price_arm`, `variant`, `is_test`, `offer_version` (+ `arm_forced` when forced, on every event of the test) |
| `d_addon_click` | "Add for $X" on the offer card ("Add to flight – $X" from iteration 2) | `placement`, `price_arm`, `variant`, `is_test`, `offer_version` (from 2026-11-19) |
| `d_addon_waitlist` | the "not ready yet" form is submitted with an email (the `d_addon` sign-up is saved) | `placement`, `price_arm`, `variant`, `is_test`, `offer_version` (from 2026-11-19) |
| `d_addon_dismiss` | "No thanks", when its reason is sent ("Done"), or when the visitor leaves the page without answering; from 2026-11-19 also the results pop-in left showing and unanswered | `placement`, `price_arm`, `variant`, `is_test`, `offer_version`, `reason` (too_expensive, wouldnt_use, not_sure, something_else, prefer_not, none_given), `via` (no_thanks, escape, left_page; from 2026-11-19) |
| `d_addon_items` | "Which of these would you actually use?" is sent with at least one box ticked | `placement`, `price_arm`, `variant`, `is_test`, `offer_version` (from 2026-11-19), `items` (comma list of walkthrough, forecast_alerts, landed_text, none; `airline` instead of `forecast_alerts` before iteration 2) |
| `d_pricing_answered` | the pricing questions are sent (once per browser) | `placement`, `price_arm`, `variant`, `is_test`, `offer_version` (from 2026-11-19), `questions_answered` (0–5; no amounts, no plan answer) |
| `d_feedback_open` | "Tell us what you think" is opened on a /d flight or compare page | `placement` (flight, compare), `price_arm`, `variant`, `is_test` |
| `d_feedback_submitted` | that feedback is sent | `placement`, `price_arm`, `variant`, `is_test` (no answers) |
| `study_share` | "Share with a friend" on the debrief is used | `method` (native = the phone's share sheet, copy), `outcome` (shared, cancelled, copied, shown = the link was displayed because copying wasn't allowed). The shared link is the plain study link tagged `utm_source=share&utm_medium=friend`, so arrivals from a share carry those on their `$pageview`; the sharer's `?v=`, `?p=` and `?test=` never travel with it. |

`placement = dashboard` is the sign-up card at the end of the study's briefing (after every section, before
the "I'm done exploring" footer; identical in A and B, added 2026-10-24). `debrief` is the form on the
debrief screen; a participant who already signed up on the briefing sees "You're on the list" there instead.

Context on every study event once a session exists: `variant` (A/B), `is_test` (`?test=1`),
`participant` (`?p=` label or null). Filter `is_test = false` for real participants.
Every event sent from a /c page (custom events, pageviews, autocapture) carries `variant` "C" and
`is_test` (the browser is in test mode, or the URL carries `?test=1`); every event from a /d page
carries `variant` "D" the same way (`frontend/lib/tool.ts`). These are stamped by URL in `before_send`, not registered as super
properties, so the study's and the tools' context never bleed into each other when one browser visits
them all.

**Version D's Flight Day Pack pricing test** (docs/FLIGHT_DAY_PACK.md, from 2026-11-18). Every visitor's first /d page
draws a price arm, 50/50 and kept in the browser: `p499` ($4.99 per trip) or `p1499` ($14.99). From then on every
event sent from a /d page (pageviews, autocapture, `interest_*`, every `d_*` event) carries `price_arm`, stamped
by URL in `before_send` like `variant`, so the study's and version C's events never get it. A team preview opened
with `?arm=p499` or `?arm=p1499` forces that arm for the tab's session and adds `arm_forced: true` to every event
(and row): filter `arm_forced` is not set, and `is_test = false`, before reading any number.

- **Revenue per offer view**, per arm: count of `d_addon_waitlist` × the arm's price ÷ count of `d_addon_view`.
  A waitlist join stands in for a purchase: nothing is charged, so this is intent at a price, not revenue.
- **Revenue per visitor**, per arm: count of `d_addon_waitlist` × price ÷ unique visitors (distinct ids) with a
  `$pageview` on /d, broken down by `price_arm`. Count unique users rather than events for both, since a
  visitor can see the card in two tab sessions.
- **Why not**: `d_addon_dismiss` by `reason`; **what they'd use**: `d_addon_items` by `items`. The amounts, the
  plan answer and every typed answer are only in Supabase (`d_feedback`, `signups`), never in PostHog.

**Flight Day Pack, iteration 2** (docs/FLIGHT_DAY_PACK.md, branch `test/flight-day-pack-2`; reached production
at 3:56 pm New York time on 2026-11-19, 20:56 UTC). The offer stopped being inline: the `results` card became a pop-in 5 s after the first
scroll, and `after_pick` a dialog that must be answered. So `d_addon_view`, `d_addon_click` and
`d_addon_dismiss` from before and after that point are not comparable; split by time. The forced choice also
raises dismiss counts (every after-pick view ends in Add or No thanks, and Escape counts as No thanks), so read
`d_addon_click` per `d_addon_view`, by arm, as the price signal, not the dismiss rate. The item key `airline`
became `forecast_alerts`. D's waitlist also opens as a dialog after 30 s of visible time (`d_popup`):
`interest_signup` by `placement` keeps it separable from the inline cards.

**Flight Day Pack tracking (2026-11-19, docs/FLIGHT_DAY_PACK.md).** The offer's six events (`d_addon_view`,
`d_addon_click`, `d_addon_waitlist`, `d_addon_dismiss`, `d_addon_items`, `d_pricing_answered`) carry
`offer_version: "v2"` from this change on (production from 4:22 pm New York time, 21:22 UTC, on 2026-11-19, so
iteration-2 events between 20:56 and 21:22 UTC have none); **a missing `offer_version` (null) means v1**, which includes the
iteration-2 events sent before this shipped, so split those by time as the note above says. `d_addon_dismiss`
also carries `via`: `no_thanks`, `escape` (the after-pick dialog) or `left_page` (the results pop-in left
showing and unanswered, with `reason: "none_given"`). The item key `forecast_alerts` replaced `airline`; old
rows with `airline` still export, in their own CSV column `item_airline_v1`. Placements are unchanged:
`results` for the pop-in, `after_pick` for the dialog.

**Aircraft tier values (`aircraft_tier` on `d_flight_view` and `d_flight_chosen`, `tier` on `d_rating_open` with `category: aircraft`).** From 2026-12-02 the aircraft rating is named by type: `wide_body`, `single_aisle` (a mainline jet, 100 seats or more) or `regional` (under 100 seats). Before that it was by size: `large` → `wide_body`; `mid` (185 seats or more) → `single_aisle`; `smaller` → `single_aisle` from 100 seats, `regional` below (the E175 and CRJs). To compare across the change, map the old values that way; `smaller` splits, so read it with the flight's aircraft (`key` and the day's schedule) where it matters.

Version D (docs/ITERATION_2.md) funnel: `$pageview` /d → `d_setup` → `d_search` → `d_flight_view` →
`d_flight_chosen`, broken down by `priorities`; `d_rating_open` by `category` shows which ratings
people look into; `interest_signup` with placement `d_flight` is the concrete ask on the flight page.

**Landing v3** (2026-11-27, `frontend/lib/d/landing.ts`): after the Nov 19–23 ad test (about 5 % of
visitors searched), /d puts the search on the first screen with three example routes and a sample
flight, drops the "Let's begin" intro and the home's priorities step, moves the priorities to an
optional panel on the results page (`d_setup` with `from: "results"`, `d_tune_open`, `d_tune_close`),
and keeps the waitlist pop-up (`d_popup`) away until the browser's first search. Every event from a /d
page carries `landing_version: "v3"`, stamped by URL like `variant`; **a missing `landing_version`
means the earlier landing**. From v3 the D funnel is `$pageview` /d → `d_search` → `d_flight_view` →
`d_flight_chosen`; `d_setup` is no longer a step before the search.

**Version D's "Window Seat" look** (built on the branch `ui/d-cinematic`, `docs/ui-d-cinematic.md`)
changes no event, property or route, but it shifts some measurements. It reached production on the
morning of 2026-11-11, New York time; the PostHog annotation "Version D: Window Seat look live" marks
the minute. Don't pool D's numbers from before and after that point:

- **View events fire a little later.** A page move is now a 760 ms plane wipe. The new page commits
  15–45 ms later than before (up to about 300 ms on a slow phone), so `d_flight_view`,
  `d_compare_view` and the sign-up card's `interest_cta_view` observer run later too. On a route
  that wasn't prefetched, they wait until the wipe ends (0.8–1.0 s). `$pageview` still comes first.
- **Time on page includes the wipe**, about 0.8 s per page move that version C doesn't have. When
  comparing C and D, measure from the end of the wipe or leave raw time-on-page out.
- **The sign-up cards moved.** Their distance from the top of the page changed (phone: results
  +98 px, flight +44, compare +202; laptop: home −261, results +155, flight −29, compare +94), so
  `interest_cta_view` rates before and after the switch aren't comparable.
- **Generated ids shifted.** React's `useId` values on the sort radios and the sign-up fields
  changed (for example `_r_1_` to `_r_3_`), and they reach autocapture as `attr__id`, `attr__name`
  and `attr__for`. Don't filter insights or actions on those generated ids. (There are no saved
  actions in the project today.)

**Version D's day-and-night sky, cloud pass and cloud faces** (branch `ui/d-cinematic-2`,
`docs/ui-d-cinematic.md`) change no event, property, route or form. They reached production at
5:55 pm New York time on 2026-11-18 (22:55:56 UTC); the PostHog annotation "Version D: pass 4 live"
marks the minute. Don't pool D's numbers across it, and split D by look:

- **Two looks, by the real sky.**
  - **When it is night:** when the sun is more than 6° below the horizon at the principal place of
    the visitor's browser time zone (civil twilight). That is about 13 h of night in New York in
    November and about 8 h in June, so night's share changes with the season.
  - **What changes:** at night only the sky and what sits directly on it change (navy, stars,
    tonight's moon, light text). Cards, ratings, prices, chips and controls are the same; unchosen
    date tiles are 90 % paper so their contrast matches day's.
  - **When it changes:** at each load and, at dusk or dawn, live (a 4-second fade within about a
    minute of the threshold). So an event's own timestamp gives its look; use the expression below.
  - **Cross-check:** clicks inside D also carry `attr__data-d-time` (and `attr__data-d-time-fade`
    during a fade) in `elements_chain`.
  - **Exceptions:** a device whose clock is wrong shows its own clock's sky, and a browser reporting
    UTC (privacy modes) always shows day.
- **Page moves take longer.**
  - A move is a 1.6 s cloud pass (it was a 0.76 s plane wipe): the clouds drift in, rest for a
    moment while the page changes under them, and drift out. `$pageview` fires when it did.
  - On a route already loaded, `d_flight_view`, `d_compare_view` and the sign-up card's
    `interest_cta_view` observer fire about 20–27 ms after it, as before (16–19 ms on the
    previous build in the same session; measured on battery).
  - On a route seen for the first time they no longer wait. In a first-visit test (prefetch
    blocked, 250 ms added to every server response; Chrome, on battery) the new page arrived with
    its content and they fired 21–25 ms after `$pageview`, where the previous build showed a
    loader and waited for its wipe, about 0.8 s after `$pageview`. `$pageview` itself still came
    about 0.3 s after the tap there, on both builds.
  - The new page first shows about 1.15 s after the tap (was about 0.3 s) and is fully shown when
    the pass ends, about 1.7 s after the tap (was 0.87 s; on battery, interleaved, 1.69–1.72 s
    against 0.85–0.87 s, and about 1.95 s on a first visit). Time on page now includes about
    1.7 s per forward move (was 0.8 s; version C none): subtract it when comparing C and D.
  - Back and Forward stay instant; reduced motion gets a 150 ms fade.
  - `interest_cta_view` can fire up to about 1.6 s before the card is uncovered.
- **Taps during a pass count as clicks.** `clicks_on_page` / `clicks_on_previous_page` count taps
  that land on the pass (autocapture ignores them), so D's clicks per page rise a little for no
  reason on the page.
- **The cloud reacts more visibly.**
  - "Noted" (happy eyes, a wide smile and a nod) on compare add and remove and on the priority
    tiles, the same in both directions and for every flight.
  - A brief brighter smile on other controls (a sort, a date tile), at most every 1.2 s, and a
    small greeting when a page settles.
  - The pick keeps its plain nod; the sign-up, the footer and sheets get nothing; the cloud is
    still not tappable.
  - `d_compare_toggle` per visitor may rise in both directions.

Version D's look at an event, as the browser decided it (`frontend/components/d/sky/time.ts`).
Replace the two `transform(zone, …)` calls with the two lines that
`node frontend/scripts/d-sky-zones.mjs --hogql` prints (the full zone lists; they read
`properties.$timezone`, the same as `zone`):

```sql
SELECT event, timestamp,
  properties.$timezone AS zone,
  coalesce(transform(zone, ['America/New_York', /* … */], [40.7, /* … */], NULL),
           toFloat(properties.$geoip_latitude)) AS lat,
  coalesce(transform(zone, ['America/New_York', /* … */], [-74.0, /* … */], NULL),
           toFloat(properties.$geoip_longitude), -toFloat(properties.$timezone_offset) / 4) AS lon,
  toHour(timestamp) * 60 + toMinute(timestamp) + toSecond(timestamp) / 60 AS utc_min,
  2 * pi() / if((toYear(timestamp) % 4 = 0 AND toYear(timestamp) % 100 != 0) OR toYear(timestamp) % 400 = 0, 366, 365)
    * (toDayOfYear(timestamp) - 1 + (utc_min / 60 - 12) / 24) AS g,
  229.18 * (0.000075 + 0.001868 * cos(g) - 0.032077 * sin(g) - 0.014615 * cos(2 * g) - 0.040849 * sin(2 * g)) AS eqtime,
  0.006918 - 0.399912 * cos(g) + 0.070257 * sin(g) - 0.006758 * cos(2 * g) + 0.000907 * sin(2 * g)
    - 0.002697 * cos(3 * g) + 0.00148 * sin(3 * g) AS decl,
  ((utc_min + eqtime + 4 * lon) / 4 - 180) * pi() / 180 AS ha,
  90 - acos(greatest(-1, least(1, sin(lat * pi() / 180) * sin(decl) + cos(lat * pi() / 180) * cos(decl) * cos(ha))))
    * 180 / pi() AS sun_alt,
  multiIf(zone = '' OR match(zone, '^(Etc/)?(UTC|UCT|GMT|GMT[+-]?0|Greenwich|Universal|Zulu|Unknown|Factory)$') OR lat IS NULL,
          'day', sun_alt < -6, 'night', 'day') AS d_look
FROM events
WHERE properties.variant = 'D' AND timestamp >= toDateTime('2026-11-18 22:55:56')
```

- Zones outside the table use the browser's own fallback (the offset gives the longitude), so the
  expression's geoip and offset fallback is approximate there. Nearly all of D's traffic so far
  reports `America/New_York` (769 of 771 events from 2026-11-11 to 2026-11-18; two reported UTC).
- The local hour, `toHour(timestamp - toIntervalMinute(toInt(properties.$timezone_offset)))`, stays
  useful as a sanity check.
- Events before the ship were all day.
- Checked read-only on 2026-11-18 over D's events since 2026-11-11: the expression ran in
  PostHog, and 10 of them (New York by day, near sunset and at night, and the two reporting UTC)
  gave the same look, and the same sun altitude to 0.01°, as `skyTimeAt` in Node.

## Funnels to build in PostHog

- **Study completion**: `study_step` step=pre → setup → dashboard → post → debrief, broken down by
  `variant`. Drop-off between `dashboard` and `post` is the key number.
- **Version C**: `$pageview` /c → `c_search` → `c_flight_view` → `c_compare_toggle` → `c_compare_view`.
- **Study interest**: `study_step` step=dashboard → `interest_signup`, broken down by `variant`
  (the card is on the briefing and on the debrief, so start at the dashboard, not the debrief; break
  `interest_signup` down by `placement` to see which of the two converts). Filter `is_test = false`.
  The sign-up rate per variant is also on the results page (`/results`), computed from session
  records — prefer that number: PostHog has no session ids, so it can't tell one person signing up
  twice from two people.
- **Version C interest**: `c_compare_view` → `interest_signup`; compare `interest_cta_view` →
  `interest_signup` by `placement` to see which page's card converts.
- **Paths**: Product analytics → Paths, start at `$pageview` on `/` or `/c`.

## Which sections relate to sign-ups

The team wants to know which parts of the briefing people open most, and whether opening them goes
with signing up. Two views, each honest about what it can and cannot say:

1. **PostHog — what gets opened.** Trends on `dashboard_section_open`, broken down by `section`
   (and by `variant`; filter `is_test = false`). "Unique users" rather than total count, so one
   person re-opening a section many times does not dominate. `score_factors_open` sits beside it
   for the smoothness-score panel.
2. **PostHog — opens → sign-up.** Funnel `dashboard_section_open` → `interest_signup`, broken down
   by `section` of the first step. Then open the funnel's **Correlation analysis** tab: PostHog lists
   the events and properties that converting users had more often than non-converting ones (e.g.
   "`dashboard_section_open` where `section = seat` — 2.1× more common among those who signed up").
   Both are within one anonymous browser id, so a sign-up on the debrief still counts; a
   participant who finished on another device does not.
3. **Results page — the per-session view.** The Interest block's **Sign-ups by section opened**
   table uses the session records: per section, the real completed sessions that were shown it,
   split into "opened it" and "didn't", with each half's sign-up count and rate (signed up = the
   record's `waitlist`, from either the briefing card or the debrief). PostHog cannot join a
   section open to a later sign-up by session (it has no session ids and no record of what each
   session was shown), so prefer the table for the rates and use PostHog for the ordering and the
   correlation hints.

Read all of it as "what went together", not "what caused what": someone curious enough to open a
section is also more likely to leave an email, and the cells are small. The booking-intent question
(`post.bookLikelihood`, "Would having this pre-flight information make you more likely to book a
flight?") is in the records only, as a distribution in the results page's "If this existed for real"
block.

## Setup

1. PostHog → Project settings → copy the **Project API key** (`phc_…`). Note the region (US or EU).
2. Vercel, frontend project → Environment Variables: `NEXT_PUBLIC_POSTHOG_KEY`, and
   `NEXT_PUBLIC_POSTHOG_HOST=https://eu.posthog.com` only for an EU project. Redeploy (fresh build).
3. Session replay: PostHog → Settings → Session replay → enable recording (masking is already set
   in the code).
