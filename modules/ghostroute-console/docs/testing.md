# Console testing and release acceptance

Use the smallest check that can reproduce a failure. For release acceptance,
run the data and GUI checks in order on the same revision. Keep production
collection and browser checks separate from synthetic results.

## Local entry points

Run the bridge from the repository root or the equivalent npm script from
`modules/ghostroute-console/app`. The bridge owns orchestration. The
[app scripts](../app/package.json) own the checks and the fixture.

| Goal | Repository root | App directory | Scope |
|---|---|---|---|
| Verify traffic accounting independently | `./tests/run-traffic.sh --intelligence` | No app required | [Traffic Intelligence fixtures](../../traffic-intelligence/tests/) use Node and in-memory SQLite |
| Measure data library code coverage | `./tests/run-traffic.sh --code-coverage` | Install dependencies first | Module, evidence and SQLite integration tests. Browser counts are separate |
| Check facts, prepared data and server models | `./tests/run-console.sh --data` | `npm run test:data` | Node and synthetic SQLite, no browser or running Next server |
| Check the served application | `./tests/run-console.sh --gui` | `npm run test:gui` | Functional browser/API checks followed by performance checks |
| Run both before a Console release | `./tests/run-console.sh --all` | `npm run test:gui:all` | Data first, then GUI. A failed stage stops the sequence |
| Reproduce just the CI smoke selection | `./tests/run-console.sh --smoke` | `npm run test:e2e:smoke` | Main interactions and Dashboard volume |
| Reproduce browser or HTTP timing failures | `./tests/run-console.sh --perf` | `npm run test:perf` | Local production build and timed requests |

Use the Node version in the root [`.nvmrc`](../../../.nvmrc) and install the locked dependencies
with `npm ci` in the app directory. For browser tests, also install Playwright
Chromium and WebKit. Run the local release checks from the repository root.

```bash
GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test ./tests/run-console.sh --all
python3 -B modules/ghostroute-console/tests/test-mobile-styles.py
```

The path above is relative to the app process. The
[seed script](../app/scripts/seed-gui-test-db.mjs) **recreates the fixture
directory**. Keep it on `modules/ghostroute-console/data/gui-test/` and never
point the seed, development server or local suites at operator data. Run
these suites serially in each checkout. They share the fixture, build output
and local test server address. Stop the development server before building.

For changes outside the app, also choose the relevant
[repository checks](../../../tests/README.md#traffic-layer-gates). In
particular, `./tests/run-traffic.sh --collection` exercises the router reader
fixtures. `./tests/run-console.sh --fast` includes module JSON contracts,
deployment and maintenance fixtures, unit checks and the build. The
`run-traffic.sh` and `run-console.sh` flags select different suites.

## Traffic Intelligence data tests

Run `node --test modules/traffic-intelligence/tests/*.test.mjs` from the
repository root before testing the integration. This suite uses Node alone.
It checks identity, replay, separate measurement sources, conversion of
earlier snapshots, missing data and the independence of the library.
The [measurement guide](../../../docs/traffic-types.md#dashboard-measurements)
defines the API denominator `flow_detail`.

## Traffic publication and freshness

Run these offline checks from the repository root with the Console app
dependencies installed. The collector uses temporary reports and SQLite.

```sh
./tests/run-traffic.sh --coverage
(
  cd modules/ghostroute-console/app
  node --test tests/combined-traffic.test.mjs tests/traffic-origin.test.mjs \
    tests/network-boundary.test.mjs tests/device-counter-source.test.mjs \
    tests/traffic-coverage-history.test.mjs
)
```

The fixtures check whether a failed health report stays visible while a
valid traffic pair reaches disk and SQLite. They also cover invalid pairs,
client and network counters, the ten-minute freshness boundary and the
difference between the last nine polls and a fixed hour. For a running
installation follow the [stability checks](../../../docs/traffic-types.md#stability-checks).
The separate `--quality` command reads live data.

## Refresh the Console preview

From the repository root, build the local server and run the
[capture script](../tests/capture-console.mjs) with the same Node and browser
versions used for GUI tests.

```bash
cd modules/ghostroute-console/app
npm run build
node scripts/prepare-e2e-server.mjs
node ../tests/capture-console.mjs
```

The script seeds a temporary database with a fixed clock, verifies the
fixture markers, starts a loopback server and blocks off-origin requests.
It uses Chromium for the desktop view and a WebKit phone profile for Mobile
Home. The browser replaces fixture captions with neutral examples. Review
both PNGs for labels, clipping and layout before committing them. Never use a
live session for documentation images. When responsibilities change, update
the [architecture diagram](../../../docs/ghostroute-console-architecture.md#architecture-at-a-glance),
its [Russian edition](../../../docs/assets/diagrams/ghostroute-console-ru.png)
and the detailed flow below together.

## From facts to a rendered page

```mermaid
flowchart TD
  A[Source JSON] --> B[Validation and normalization]
  B --> C[SQLite facts and aggregates]
  C --> D[Prepared windows and page summaries]
  C --> E[Server selectors]
  D --> E
  Q[Request parameters] --> E
  E --> F[View models]
  F --> G[Server-rendered HTML]
  E --> H[JSON API]
  G --> I[Browser and API comparisons]
  H --> I
```

A **prepared window** is a stored result for a period and traffic class. A
**view model** is the server-side result prepared for a particular view,
including presentation choices such as ordering, selection and labels.
Server-side rendering (SSR) turns that data into HTML. Next.js route handlers
also read server models and project selected fields into HTTP responses.
The page can render without fetching its own JSON endpoint. A browser test
can still compare those outputs when their scopes match.

| Owner | Input | Output and responsibility |
|---|---|---|
| Source modules and collector | Module-owned JSON, cursors, counters and timestamps | Validate source contracts, freshness and measurement roles before publication. Keep the operator traffic report outside the machine path |
| [Traffic Intelligence](../../traffic-intelligence/lib/accounting/) and [collector](../app/scripts/lib/normalize.mjs) | Accepted snapshots and identity evidence | Traffic Intelligence prepares facts, DNS rows, client totals, flow rankings and windows. The collector supplies the SQLite writer |
| [Server selectors](../app/src/lib/server/selectors.ts) and [page parameters](../app/src/lib/server/page.ts) | Prepared data, period, class, route, channel, client, search and pagination where supported | Scoped totals, rows and evidence. Keep accounting, attribution and database access on the server |
| [App Router pages](../app/src/app) and [components](../app/src/components) | View models and URL state | Accessible HTML, native forms and links, chart readouts, explicit empty or unmeasured states and selected-row details |
| [API handlers](../app/src/app/api) | Request parameters and server results | JSON contracts, field selection, redaction and pagination metadata |
| [Browser delivery](../vps/buffer-proxy.py) | Server HTML, shared styles and proxy settings | Public mobile first paint, compression and a usable document when external assets are unavailable |

### Network measurement checks

- `tests/run-traffic.sh --accounting` tests both forwarding directions,
  duplicate rules, busy tables, rollback, hairpin DNAT, proxy redirects,
  empty leases, counter resets and event continuity.
- `tests/run-traffic.sh --collection` adds legacy and extended rows, cutoff
  handling, separate interface totals and local forwarding. Unavailable
  counters must survive the boundary as null.
- [SQLite boundary tests](../app/tests/network-boundary.test.mjs) replay
  same-day readings and exercise period rollover, missing scopes and pruning.
- [Browser tests](../app/tests/e2e/dashboard-volume.spec.ts) verify download,
  upload and local values independently of client filters on desktop, mobile
  and WebKit. [Public delivery](../app/tests/e2e/public-delivery.spec.ts)
  checks layout with external styles blocked. A local pass cannot establish
  which switched packets reach the real router.

### Dependency boundaries

A page can call a server selector or view builder. A view builder can consume
selectors and pure transformations. Keep the reverse dependencies out of the
data layer. A selector should be callable without loading a React component,
starting Next.js or making an HTTP request to the same application. Put
formatting and interaction in the renderer. Keep direct SQLite queries,
collector imports and aggregation out of components. Treat a dependency
violation as an architecture defect even when the displayed values happen
to match. [The dependency test](../app/tests/layer-boundaries.test.mjs) checks source
imports in both directions. [The data verifier](../app/scripts/verify-data.mjs)
loads TypeScript selectors directly with Node, reconciles the three periods
across five traffic classes and compares channel totals, application selection,
DNS visibility and evidence totals at different page sizes. It always opens
the local GUI fixture. The seed command rejects a nonempty custom directory.
The generator spreads daily samples across the elapsed part of the Moscow
day and leaves the historical offsets intact. [A clock-controlled test](../app/tests/seed-midnight.test.mjs)
checks both sets of rows and the prepared rankings just after midnight.
[Pagination fixtures](../app/tests/list-pagination.test.mjs) cover a late
matching session, refreshed DNS results and a retained stream of 55,000 events
and decisions, without relying on HTML labels. For background and unclassified
events without a device filter, SQLite projects just the classification fields
for the total. The ordered query stops once it has enough matching rows.
The test counts full rows read, including nonmatches, and checks the final page.
For sessions already ordered and filtered in SQL, the page query counts the
matching window before fetching full records. An out-of-range request still
reports the same total. Live metadata may be reused across pages. Each response
must keep its own flow values even when identifiers are unchanged.

[Flow presentation](../app/tests/flow-presentation.test.mjs) checks the
weighted order against the original byte counts and limits the full records
read to the visible page. [Live history](../app/tests/live-model-load.test.mjs)
checks alias resolution, unknown addresses and a single registry read per
batch. The event stream reads the same freshness and alarm inputs as the
diagnostic model without loading its inventory, DNS list or coverage. Change
a prepared window between two reads without advancing the source snapshot
to check Dashboard, Budget and Apps cache invalidation.

[DNS window selection](../app/tests/client-dns-window.test.mjs) verifies that
a prepared client result skips the raw log. When the result is empty, the
weekly and monthly fallback checks the period markers on just the relevant
DNS and Live snapshots. Alias matching iterates candidates in time order
until it has enough matches. Measure a single device and period at a time
when profiling this path on a populated database. Run the browser performance
suite separately from a bulk history audit.

[DNS retention](../app/tests/flow-dns-retention.test.mjs) replays an identical
measurement after its verified answer expires and checks the aggregate once.
[Flow details](../app/tests/flow-dns-fallback.test.mjs) reject unrelated,
ambiguous and late DNS answers. Both suites use isolated databases.

### What a model test can isolate

The [Dashboard API](../app/src/app/api/dashboard/route.ts) serializes
`buildDashboardModel` totals and analytics. The [Dashboard page](../app/src/app/page.tsx)
calls [dashboardView](../app/src/lib/server/selectors/dashboard-view.ts) to
combine the model with today's chart points, channel traffic and rankings.
The [ranking helpers](../app/src/lib/dashboard-view.mjs) are independent of
React. The [unit fixtures](../app/tests/dashboard-view.test.mjs) check empty
results, zero values, partial evidence and the denominators used by each card.

For a synthetic window with 200 client bytes and 100 flow-detail bytes,
let the two named destinations account for 30 and 10 bytes. The remaining
60 detail bytes have no usable label. Expect destination shares of 30% and
10%, with bars at 100% and about 33% of the leader. App-family shares also
use the 100 detail bytes. The client ranking uses all 200 client bytes.
Check that a missing detail denominator displays a dash. Compare the card
totals to the [prepared coverage fields](data-pyramid.md#interval-ownership)
before the display limit. The sum of visible rows can be smaller.

[DNS replay fixtures](../app/tests/flow-dns-retention.test.mjs) exercise
expiry, conflicting names and changes to sample identity. Replaying a fact
must keep only one measurement, preserve a verified name when its original
DNS answer expires and use the incoming route evidence. Ambiguous names
must stay ambiguous across subsequent snapshots.

The [flows API](../app/src/app/api/flows/route.ts) returns a paged session
list and removes raw evidence. A row selected in Flow Explorer also has a
detail view. Compare the session identifier and measurement first, then the
formatted byte label and navigation target.

## Data checks without browsers

The data stage combines isolated unit fixtures with a shared synthetic
database. Use `npm test` for the Node tests. To reproduce a single database
assertion after seeding, run that verifier in the app directory with
`GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test` set. For example, isolate
a Dashboard ranking defect first, then compare the server results over
the freshly seeded database.

```bash
cd modules/ghostroute-console/app
node --test tests/dashboard-view.test.mjs tests/flow-dns-retention.test.mjs
export GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test
npm run seed:gui
npm run verify:aggregates
npm run verify:data
```

| Check | Input | Expected evidence |
|---|---|---|
| Node tests under [app/tests](../app/tests) | Individual fixtures, temporary schemas and modeled inputs | Assertions on source freshness, normalization, cache invalidation, identity, byte ownership, retention and model behavior |
| `seed:gui` | Synthetic sessions, DNS interest, devices, events and alarms | A local SQLite fixture with enough rows for multiple pages and prepared windows for today, week and month |
| `verify:timezone` | Fixed UTC samples | Moscow day, week and month boundaries and five-minute buckets round-trip correctly |
| `verify:aggregates` | Prepared Dashboard, Clients and safe report payloads for three periods and five traffic classes | Required windows exist, byte splits are valid and comparable totals reconcile. Review drift and missing-source warnings even when the process exits successfully |
| `verify:data` | Seeded SQLite and the server's own selectors | Assertion failures identify model discrepancies before HTML, browser or transport concerns enter the test |
| `bench:dashboard` | Repeated reads and JSON parsing of prepared Dashboard windows | `dashboard_prepared_p95_ms` stays below the configured limit, 500 ms by default. This measures the cost of reading and parsing the stored payload |

Compare like with like. Sum all client pages for the same period and class.
Measured bytes must equal the sum of Via VPS, Direct and Unknown. A route
label alone does not establish a measurement. DNS interest counts queries.
Destination and application evidence can cover only part of the client
volume. Preserve gaps and uncertainty when comparing these series. Assess
collector health separately from a client's observed traffic. See [monitoring principles](monitoring-principles.md)
and [aggregate verification](data-pyramid.md#verification-at-the-retention-boundary).

## GUI, SSR and API checks

`test:e2e:gui` rebuilds and serves the production standalone app on the fixture.
[Server preparation](../app/scripts/prepare-e2e-server.mjs) copies the
static and public assets into the standalone tree. The
[Playwright projects](../app/playwright.config.ts) use Chromium for desktop
and Android emulation, and WebKit for the iPhone profile. Some assertions
target one project. Review failures and unexpected skips by project.

| Spec in [tests/e2e](../app/tests/e2e) | What to inspect |
|---|---|
| `smoke.spec.ts` | Routing, filters, selected details, pagination, search, alarms, chart keyboard focus, desktop table typography and row height, mobile navigation and tap targets at 320 px |
| `dashboard-volume.spec.ts` | Today's all-traffic total versus every page of the Clients API, channel totals and the chart. The SVG area ends at the last observation |
| `budget-window.spec.ts` | Dashboard, Budget, Clients and safe report API comparisons for today/week/month and all five classes. Check the billing reset shown in HTML |
| `mobile-traffic.spec.ts` | Mobile client rows, the first five desktop destinations and route amounts for today, flow search links, application evidence and device selection |
| `universal-measurement.spec.ts` | Unmeasured connections remain distinct from measured zero in the UI and the flows API omits raw evidence |
| `performance.spec.ts` | Separate `test:perf` run. Page markers must appear in under 2.5 seconds, API responses in under 1.5 seconds. The rapid sidebar hop to Live allows 3 seconds |
| `public-delivery.spec.ts` | Separate authenticated post-deployment checks for the public delivery path |

Dashboard acceptance compares the displayed client volume, unknown route,
labelled bytes, denominator, percentage and preparation time against the same
API window. Exercise the narrow mobile layout and switch through an empty
class on desktop. The whole-network reading must survive a class filter.

На Dashboard сверяйте объём клиентов, неизвестный маршрут, подписанные
байты, знаменатель, процент и время подготовки с API за тот же период.
Проверьте узкий экран и переход к пустой категории. При смене категории
общая статистика сети должна сохраняться.

For Apps, include a device with destinations beyond the first page. Check
that changing the family page preserves the named, unassigned and overall
amounts. Narrow the device's evidence by route, channel, confidence or class.
Only matching detail should remain. Check the service DNS toggle separately
and confirm that it leaves the byte counts unchanged.

When adding a field, test the model using minimal deterministic input first.
For an API field, also verify its JSON shape and any fields that must stay
private. For an operator-visible value, assert the rendered label, selected
row and a second page or filter where the value should change. Use a
separate test for timing so a slow request cannot mask a wrong result.

The local performance suite runs in Chromium, including mobile-sized page
requests. The functional iPhone project supplies WebKit coverage. The Python
mobile styles fixture checks that the proxy can inline shared component
CSS after removing external stylesheets. It cannot prove a public response
reached Safari with those rules applied.

## Locating a regression

1. **Write down the scope.** Record the synthetic case, route, period, traffic
   class, client, filters, page size and selected row. Dashboard Client traffic today
   and the Flow Explorer, DNS and Live lists use the current day. The Dashboard
   route split can be historical. Its channel comparison uses the period only.
2. **Trace the first wrong value.** If the prepared payload is wrong, inspect
   the source interval, identity mapping and aggregate boundaries. If the
   payload is correct and a selector is wrong, inspect its filters, grouping,
   sort order and cache version. Add a fixture at that first failure.
3. **Compare the two consumers.** Correct model and wrong JSON points to
   parameter parsing or response projection. Correct JSON and wrong HTML
   calls for checking SSR selection, rounding, links and the active query.
   Compare stable IDs before labels. Compare page totals before page contents.
4. **Separate rendering from transport.** For a local-only layout failure,
   check the actual CSS, focus and overflow. If local rendering passes and
   the public page fails, compare redirect targets, delivered styles, script
   removal, compression and the running build. Keep traces and deployment
   evidence private. Re-run the failing layer and affected downstream checks.

## Release evidence

Record the tested Git revision and results for each stage. After local
checks pass, follow the [UI rollout and Git rollback procedure](operator-runbook.md#console-ui-release-and-git-rollback).
Verify [collection and deployed data](operator-runbook.md#verify-the-running-release)
after the startup queue settles. Run the [live performance suite](operator-runbook.md#live-vps-performance-gate)
and [public browser checks](operator-runbook.md#browser-and-dependency-upgrade-gate)
on that same build. Check the public iPhone redirect, applied styles, Live
summary, channel filters and desktop inline flow detail. Repeat those checks
after rollback. Never run a seed command on the deployed database.
