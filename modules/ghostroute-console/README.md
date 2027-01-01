# GhostRoute Console

[All modules / Все модули](../README.md) · [System map](../../docs/architecture.md#system-map) · [Карта системы](../../docs/architecture.md#карта-системы)

Console displays [prepared traffic data](../traffic-intelligence/README.md).
The collection queue and SQLite writer live here. The Traffic Intelligence
library owns byte arithmetic, domain and application attribution. The
[recent feed](../../docs/traffic-publication.md) updates independently.

Интерфейс выбирает период и клиента, показывает готовые итоги и разбивает
списки на страницы. Правила подсчёта задаёт Traffic Intelligence.
[Как читать время публикации](../../docs/traffic-publication.md#как-читать-время)
· [Проверки данных и интерфейса](docs/testing.md).

The [traffic panel](../../docs/traffic-types.md#peer-transfers-and-downloads)
shows catalog coverage among named bytes and among all measured bytes.
Peer transfers, possible P2P video and tentative estimates stay separate.
[Панель трафика](../../docs/traffic-types.md#передачи-между-пирами-и-загрузки)
показывает долю приложений среди именованных байтов и среди всех потоков.
Для передач между пирами и возможного P2P-видео указаны уровни уверенности.

[Traffic Intelligence stability checks](../../docs/traffic-types.md#stability-checks)
([Проверка стабильности](../../docs/traffic-types.md#проверка-стабильности))
cover the paired snapshots, worker output and coverage card on desktop and mobile.

[Coverage history](docs/traffic-coverage-history.md) provides byte-weighted
daily and weekly diagnostics for the retained flow samples.

[Client traffic](docs/client-traffic.md) ([Русский](docs/client-traffic-ru.md)) covers the desktop and mobile
Apps and Domains views, client isolation, filters and drilldown.
[Traffic quality](../../docs/traffic-quality.md) defines the byte accounting
and release checks.

## Dashboard and client activity

Open `/` on desktop or `/m` on a phone. Under **Apps & domains**, choose
a client and select **Show**. Select an app to see its domains. **Latest**
sorts by the last observed interval. The selector lists up to 100 active
clients. Open **Clients** for the full inventory. The phone overview covers
today. Desktop uses the selected period and traffic class. Old preview
bookmarks redirect to these pages and keep the query parameters.

**Apps** and **Clients** use the same prepared profile activity. The profile
counter measures volume. For destinations with only connection records, read
the counts and last observed time. Background activity is possible. A DNS
query alone cannot establish a visit. See [client traffic](docs/client-traffic.md)
and [UI rollback](docs/operator-runbook.md#console-ui-release-and-git-rollback).

## Сводка и активность клиентов

Откройте `/` на компьютере или `/m` на телефоне. В блоке **Apps & domains**
выберите клиента и нажмите **Show**. Нажмите на приложение для просмотра его
доменов. **Latest** сортирует по последнему интервалу наблюдения. В списке
до 100 активных клиентов, полный перечень доступен в **Clients**. На телефоне
сводка показывает сегодняшний день, на компьютере учитывает выбранные период
и класс трафика. Старые закладки предварительного просмотра перенаправляют
на основные страницы с сохранением параметров.

В **Apps** и **Clients** используется одна подготовленная сводка. Общий объём
измеряет счётчик профиля. Если для назначения известны только соединения,
видны их число и время последнего наблюдения. Возможна фоновая активность.
Один DNS-запрос не подтверждает посещение сайта. [Подробнее](docs/client-traffic-ru.md).

### Collector ownership and freshness

Use the [traffic reset procedure](docs/operator-runbook.md#explicit-traffic-history-reset)
to begin a new accounting period. It pairs the SQLite reset with starting
counter readings and a shared UTC cutoff. Keep this state with the data
across upgrades. Full and light jobs reject older accounting windows.
Live and DNS jobs check event and source window times before publication.

Scheduled full, light and live jobs run one at a time in arrival order.
A full run has 35 minutes for collection and publication. A successful
run shorter than the default 15-minute interval counts toward that interval,
with at least three minutes of rest. A failure, skip or run lasting the
interval or longer waits a full interval. A queued job starts its own timeout
when it launches. Check [collector timing](docs/operator-runbook.md#collection-cadence)
before starting a manual job. During a rebuild, Flow Explorer continues to
show the latest published sessions from the current Moscow day.

Collector locks identify a Linux process by boot ID and process start time as
well as PID. A recycled PID must not suppress future detailed collection.
Legacy per-collector locks are recovered when their PID belongs to a different
script. An active writer remains protected regardless of lock age. Cleanup
removes only the lock content owned by that invocation. Lock contention exits
with temporary-failure code 75 rather than reporting a successful collection.

Validate ingestion before investigating presentation: compare the latest
`traffic_summary`, `traffic_evidence`, and `traffic_facts` timestamps, inspect
collector errors and locks, then verify current-period volume and destination
facts. A fresh summary does not establish that detailed collection is healthy;
zero destination evidence is not proof of zero destination traffic. Never
allocate missing bytes to applications to conceal an ingestion gap.

The source fix applies to new imports. Existing SQLite facts and prepared
windows can still contain legacy grouped conntrack rows from earlier imports.
Check that retained detail has been corrected before using it to validate GUI
totals. Rebuilding a prepared window from unchanged facts can carry the same
inflated bytes forward. Previously unmeasured destination bytes cannot be
reconstructed from LAN or profile totals.

`app/tests/collector-lock-identity.test.mjs` covers live peer exclusion, stale
process identity, legacy PID reuse and ownership-safe release. Run these tests
on Linux as well as local Node tests before installing lock changes. Follow
with source snapshot freshness and numeric parity checks, then prepared-model
and GUI checks; a renderer test alone cannot validate collection recovery.
`verify:post-deploy` requires each mandatory source snapshot to be no more than
one hour old and rejects missing, invalid or future timestamps. The dedicated
`collector-source-health.test.mjs` regression demonstrates that a fresh summary
cannot mask a day-old detailed snapshot or an old successful collector run.

Development and container builds use Node LTS 26.13.1 (root `.nvmrc`). Exact
dependencies are locked and checked against the
[software inventory](../../docs/runtime-inventory.md). Next 16 build/dev commands
explicitly use Webpack; Tailwind 4 uses `@tailwindcss/postcss`.

The seeded GUI gate covers desktop Chromium, Android and iPhone WebKit. Its
standalone fixture copies static/public assets before launch and asserts applied
mobile CSS, so an unstyled HTML response cannot count as a passing first paint.
`npm run test:perf` builds and measures the production standalone server; dev
compilation and Fast Refresh are not production latency evidence.
After any public deployment, also run the live performance and public iPhone
delivery gates; local fixtures do not verify the public buffer proxy.

Router collection uses a dedicated service SSH key with a router-enforced fixed
report allowlist. The operator administrative key stays on the control Mac.
Alarm acknowledgement metadata stays on the VPS. See
[credential separation and rollback](../../docs/console-router-ssh-access.md).

### Read-only operational workbench for GhostRoute routes, clients and health

![Status](https://img.shields.io/badge/Status-Active-brightgreen)
![Mode](https://img.shields.io/badge/Traffic%20views-Read--only-2F80ED)
![Mobile](https://img.shields.io/badge/Mobile-%2Fm%20no--JS%20health-5B5FC7)
![Tests](https://img.shields.io/badge/Tests-Functional%20%2B%20Performance-18A058)
![Safety](https://img.shields.io/badge/Safety-No%20runtime%20deploys-F2B84B)

Documentation policy: English docs are the developer-facing ground truth. The
Console UI and module docs should describe factual read-only evidence, not imply
live control-plane authority.

Architecture details live in
[`docs/ghostroute-console-architecture.md`](../../docs/ghostroute-console-architecture.md).
Monitoring semantics live in
[`monitoring-principles.md`](docs/monitoring-principles.md).
Operational details live in
[`operator-runbook.md`](docs/operator-runbook.md).

---

## Console preview

| Desktop dashboard | Mobile Home |
| --- | --- |
| [![Desktop dashboard with daily volumes, routes, clients and destinations](docs/images/console-desktop.png)](docs/images/console-desktop.png) | [![Mobile Home with channel totals, clients and destinations](docs/images/console-mobile.png)](docs/images/console-mobile.png) |

The first panel separates Internet download and upload from observed local
forwarding. The client chart and route split below it use independent counters.
See [measurement scope](docs/monitoring-principles.md#internet-and-local-traffic).

These [local captures](docs/testing.md#refresh-the-console-preview) use synthetic
traffic and neutral display names. Select a destination on Mobile Home to
search for it in Flow Explorer. The desktop rankings show how much measured
flow detail has an identifiable destination or app. Open Apps for a device
to compare named families with its unassigned remainder.

## TL;DR

The VPS deployment keeps up to 14 days of traffic detail. Daily client
totals and their matching `all` rows remain for up to 31 days. Normalized detail
expires within two days. Heavy JSON and SQLite payloads expire after six
hours, with the latest traffic observation retained for at most a day.
By default Compose enables `GHOSTROUTE_COMBINED_TRAFFIC=1`. The full collector
obtains facts and evidence in a single report call, publishes two snapshots
and runs SQLite maintenance every two weeks.
See the [maintenance guide](../../docs/maintenance-and-retention.md)
for cleanup scope, database compaction and protected rollback/operator state.

Channel identity includes D, anyT (AnyTLS), and Snell. Settings exposes symbolic
profile inventory with production/experimental lifecycle labels on desktop and
mobile. Inventory is distinct from live health and byte-accounting coverage;
missing channel evidence must not imply zero traffic or a healthy service.
Health Center and raw mobile Health include runtime cards for D, anyT and Snell,
with observation time and explicit application-probe coverage.
See [channel observability and release boundaries](docs/channel-observability-plan.md).

GhostRoute Console is the read-only GUI for the existing GhostRoute operational
modules. It consumes JSON snapshots from Traffic Observatory, Health Monitor,
DNS/Catalog Intelligence and a sanitized local routing-policy snapshot, rebuilds
bounded SQLite read models, and renders Dashboard, Flow Explorer, DNS, Clients,
Health, Live, Catalog, Budget, Reports and Settings surfaces. The module is
intentionally a consumer of evidence, not a second source of truth or a hidden
deploy mechanism.

```text
Module-owned JSON snapshots
  Traffic Observatory     Health Monitor     DNS/Catalog Intelligence
  Sanitized routing policy snapshot
             |                 |                       |
             +-----------------+-----------------------+
                               |
                               v
SQLite read models and prepared summaries
  flow_sessions / dns_query_log / device_inventory / alarm_events
  console_page_summaries / read_model_state / console_settings
                               |
             +-----------------+------------------+
             v                                    v
Full Console workbenches                    Mobile Console /m
  wide tables, charts, panels                 capped rows, plain links,
  and deeper evidence                         no-JS mobile health
```

## Surface Status

Console has two operator surfaces over the same prepared data:

| Edition | Routes | Intended use | Shape |
|---|---|---|---|
| Full Console | `/`, `/traffic`, `/dns`, `/clients`, `/channels`, `/apps`, `/health`, `/live`, `/intelligence`, `/catalog`, `/budget`, `/reports`, `/settings` | Desktop/laptop investigations, wide tables, charts and evidence panels. | Next.js workbench with sidebar, filters, selected-row panels and deeper raw evidence where appropriate. |
| Mobile Console | `/m`, `/m/traffic`, `/m/dns`, `/m/clients`, `/m/channels`, `/m/apps`, `/m/health`, `/m/live`, `/m/catalog`, `/m/settings` | Remote triage from iPhone/Safari or constrained networks. | Capped rows, plain document links, compact cards and raw no-JS `/m/health`; every page links back to the full desktop route with `desktop=1`. |

| Surface | Status | Evidence source | Notes |
|---|---|---|---|
| Dashboard `/` | Active | `flow_sessions`, traffic summaries, quotas | Read-only traffic analytics, top clients and top destinations. |
| Flow Explorer `/traffic` | Active | `flow_sessions` | Dense flow workbench with URL-selected detail panel. |
| DNS Query Log `/dns` | Active | `dns_query_log` | Paged DNS evidence with client and catalog context. |
| Clients `/clients` | Active | `device_inventory`, flow rows | Physical-device inventory with channel and traffic evidence. |
| Channels `/channels` | Active | channel traffic, client and health summaries | Channel comparison, history and client drilldown. |
| Apps `/apps` | Active | app families, device and DNS evidence | Application activity by device. |
| Health Center `/health` | Active | prepared health summaries, alarms, probes | Desktop triage with Deploy Gate, leaks and Alarm Center. |
| Live `/live` | Active | append-only live events and bounded summaries | Event snapshots and client activity, not a continuous per-second stream. |
| Intelligence `/intelligence` | Active | classified traffic and advisories | Destination evidence and candidate rules for review. |
| Catalog `/catalog` | Active | catalog snapshot read models | Review surface; runtime deploy remains separate. |
| Budget `/budget` | Active | traffic quota settings and summaries | VPS/LTE usage and quota posture. |
| Reports `/reports` | Active | stored snapshots and summaries | Read-only reporting surface. |
| Settings `/settings` | Active | non-secret runtime inventory and sanitized routing-policy snapshot | Shows runtime posture, selected Home Wi-Fi/LAN full-VPS clients and Channel A/B/C profile policy without exposing endpoints or raw MAC/IP/DNS. |
| Mobile `/m/*` | Active | same read models, capped pages | Ultra-light iPhone/Safari surface with no-JS `/m/health`. |

```text
Full Console
  /              Dashboard analytics and status overview
  /traffic       Flow Explorer workbench
  /dns           DNS Query Log
  /clients       Device Inventory
  /channels      Channel comparison and history
  /apps          Application activity
  /health        Health Center, Alarm Center, Deploy Gate and leaks
  /live          Event snapshots and client activity
  /intelligence  Destination and rule review
  /catalog       Read-only catalog review
  /budget        Quota posture
  /reports       Stored reports
  /settings      Runtime inventory and safety gates

Mobile Console
  /m             Compact ops summary
  /m/traffic     Lightweight flow list
  /m/dns         Lightweight DNS list
  /m/clients     Lightweight clients list
  /m/channels    Compact channel comparison
  /m/apps        Compact application activity
  /m/health      Raw no-JS triage page
  /m/live        Compact event stream
  /m/catalog     Lightweight catalog list
  /m/settings    Routing policy and runtime posture
```

### Console navigation

The graphite layout uses mint for the active selection and lilac for comparison.
The desktop sidebar groups pages under Overview, Traffic, Analysis and System.
The header shows snapshot freshness and links to alerts. The dashboard keeps
current status separate from traffic for the selected period. Chart details are
available on keyboard focus as well as hover.

At default zoom, Flow Explorer, DNS, Clients and the Apps device list use
52 px rows with 15 px primary text and 13 px column headings and details.
Related details sit below the main value, such as a DNS query count below
its domain. Explanations in the app family table can wrap onto more lines.

Mobile lists use 16 px primary text and touch targets at least 44 px tall.
Home, Flows, Clients, Channels and Health stay in the bottom bar.
More opens Live, DNS, Apps, Catalog and Settings. These are native links.
On Home, Top destinations shows up to five entries from the daily Dashboard
ranking. Tap a destination to search today's flows. The mobile first paint
uses inline styles. Health remains a standalone HTML page that works without
JavaScript.

## Why This Exists

GhostRoute already has module-owned CLI reports for routing, health, DNS,
catalog and traffic. Console exists to make those prepared facts easier to
inspect from a browser without creating a second operational authority. It keeps
the operator loop compact: confirm freshness, inspect flows, explain routing
decisions, verify client attribution, review alarms and decide whether a
separate deploy action is safe.

The design favors boring boundaries over convenience magic:

- JSON reports and SQLite read models are the machine contracts.
- Router/VPS runtime changes stay outside the GUI unless an explicit controlled
  action prepares an audited operator artifact.
- Empty or missing evidence renders as `not observed` or an empty state.
- Mobile pages are intentionally lighter than desktop workbenches.

## Overview

Console reads raw snapshots into `modules/ghostroute-console/data/` during local
development and into `/opt/ghostroute-console/data` on the VPS. The collector
stores raw JSON under `snapshots/` and an embedded SQLite database at
`ghostroute.db`. Full collection prepares traffic windows for the GUI and
APIs. Light and live jobs can advance the header timestamp independently.
See [when Dashboard totals change](docs/operator-runbook.md#when-dashboard-totals-change).

The current observability slice includes:

- Flow Explorer read models and route explanation evidence.
- DNS Query Log with route, catalog, risk and client context.
- Alarm Center, Deploy Gate, Health Center probes and leak-check evidence.
- Dashboard traffic analytics, quota posture and top clients/destinations.
- Client/device attribution with private operator-local registry support.
- Routing policy Settings for selected Home Wi-Fi/LAN full-VPS clients and
  Channel A/B/C profile policy from a sanitized local snapshot.
- Append-only live DNS/flow/route events and client activity summaries.
- Controlled catalog review, notification settings and audited ops actions.
- Mobile `/m` pages for reliable remote triage from iPhone/Safari.

## How It Works

Console is a read-only evidence pipeline with two browser editions on top of the
same prepared data.

```text
1. Source modules produce JSON
     traffic-summary / traffic-facts / traffic-daily-report
     router-health-report / leak-check / deploy-gate evidence
     domain-report / dns-forensics-report
     policy-snapshot.local.json for selected full-VPS/profile policy
       (rendered from Vault during Console deploy)
     live-events-report for bounded router log-tail events

2. The collector stores facts
     raw JSON snapshots -> data/snapshots/
     normalized rows    -> SQLite source tables
     append-only live   -> events / route_decisions / live_cursors

3. Read-model rebuild prepares UI data
     flow_sessions          -> Dashboard, Flow Explorer, Clients, Live activity
     dns_query_log          -> DNS Query Log and DNS-interest evidence
     device_inventory       -> Clients physical inventory and attribution
     alarm_events           -> Alarm Center and operator state overlay
     console_page_summaries -> fast Health, Live and mobile home/shell summaries
     read_model_state       -> freshness, source versions and cache keys

4. Request-time selectors stay bounded
     pages read prepared rows, not full raw reports
     missing evidence renders as not observed
     route accounting keeps Total = Via VPS + Direct + Unknown
     legacy traffic-report rows stay debug-only and are excluded from GUI totals
     short in-process cache follows read_model_state and snapshot metadata

5. Full Console serves investigations
     /traffic, /dns, /clients, /health and /live keep wide tables,
     filters, selected-row panels, charts and deeper evidence where useful.

6. Mobile Console serves remote triage
     /m uses the prepared mobile_home summary for the first screen; deeper /m/*
     pages use the same read models with capped rows and plain links.
     /m/health is raw no-JS HTML so iPhone/Safari can read health state from one
     authenticated document without waiting for React hydration.
```

The key boundary is simple: Console renders prepared facts and operator state
overlays; router/VPS runtime changes remain separate explicit actions.

Traffic accounting has an additional guardrail: operational Dashboard, Clients
and Live totals are built only from eligible Traffic Observatory facts whose byte
split satisfies `bytes = via_vps_bytes + direct_bytes + unknown_bytes` with no
negative components. Legacy `traffic-report`-derived allocation rows can remain
stored for debug/history, but they are not allowed into prepared traffic windows.

## Public Commands

```bash
./modules/ghostroute-console/bin/ghostroute-console dev
./modules/ghostroute-console/bin/ghostroute-console build
./modules/ghostroute-console/bin/ghostroute-console collect-once
./modules/ghostroute-console/bin/ghostroute-console collect-light
./modules/ghostroute-console/bin/ghostroute-console repair-aggregates --from 2026-05-07 --to 2026-05-08 --dry-run
./modules/ghostroute-console/bin/ghostroute-console verify-post-deploy
./modules/ghostroute-console/bin/ghostroute-console alarm-state --json get
./modules/ghostroute-console/bin/ghostroute-console doctor
./modules/traffic-observatory/bin/traffic-summary --json today
./modules/traffic-observatory/bin/live-events-report --json --limit 200
```

## Safety Boundaries

- Runtime-safe by default: no router deploy, hidden service restart or direct
  catalog deploy.
- Controlled actions require explicit confirmation and write audit records.
- Catalog apply prepares local patch/rollback references; router deploy remains
  a separate operator action.
- No seed data appears in production UI.
- Basic Auth protects HTML, API and operator data routes in public deployment.
- Immutable Next.js assets and browser metadata probes may bypass Basic Auth to
  avoid iOS Safari static-asset auth loops.
- The public Console listener is separate from the Reality/layer4 `:443`
  surface.

## Data And Read Models

Detailed ingestion defaults to fifteen minutes both day and night. Router evidence
is sampled every five minutes independently of accounting-rule maintenance. Dashboard
rankings use measured destination names and catalog matches. A provider
estimate stays in the detailed IP view. Top destinations and Top app families show
shares of all flow-detail bytes in the selected window, including unnamed IP
traffic. The client total can cover more traffic. For a discrepancy, follow
[the comparison steps](docs/operator-runbook.md#investigating-different-traffic-totals).
Mobile DNS lists use DNS evidence independently of application bytes. See
[the data contract](docs/data-pyramid.md) and the
[collection/data/GUI gates](../../tests/README.md#traffic-layer-gates).

Core read models are rebuilt from factual snapshots:

| Read model | Purpose |
|---|---|
| `flow_sessions` | Flow Explorer, Dashboard route analytics, client traffic, safe DNS/SNI/egress evidence. |
| `dns_query_log` | DNS Query Log and DNS-interest context. |
| `device_inventory` | Clients inventory, attribution and selected-device detail. |
| `alarm_events` | Alarm Center evidence and operator state overlay. |
| `client_traffic_5min`, `client_traffic_hourly`, `client_traffic_daily` | Prepared client-first traffic aggregates for Dashboard, Clients, Budget and week/month windows. |
| `client_traffic_by_lane` | GUI-ready per-client lane summary for `/clients` tabs: `all`, `client_observed`, `service_system`, `privacy_risk`, `shared_infra` and `unknown_review`. |
| `client_destination_by_lane` | Matching per-client destination drilldown by lane/category/decision hint for the Clients side panel. |
| `client_route_evidence_defects` | Per-client/per-destination route evidence diagnostics for `unknown_route`, `counter_allocated`, `mismatch` and `intent_only_*` bytes; rendered separately from content lanes. |
| `ip_prefix_catalog`, `ip_enrichment_cache` | Optional local-first IP/provider enrichment cache. Advisory metadata only; never changes routing or blocking. |
| `dns_log_5min` | Prepared DNS query aggregate for DNS Query Log and DNS-interest counts. |
| `top_clients_window`, `top_destinations_window` | Pre-ranked today/week/month lists built by the collector for every traffic class. |
| `traffic_window_snapshots` | Prepared today/week/month dashboard, client, DNS and report payloads for `all`, `client`, `personal_cloud`, `service_background` and `unclassified`. |
| `aggregate_state` | Watermarks/status for prepared aggregate layers and dashboard windows. |
| `console_page_summaries` | Prepared Health/Live/mobile summaries, including `mobile_home`, for fast request paths. |
| `read_model_state` | Rebuild freshness, source version and cache keys. |
| `console_settings` | Non-secret settings and runtime posture. |

Prepared traffic rankings include measured stable client/profile identities even
before an operator alias is assigned. The private registry supplies verified
names; missing ownership does not remove bytes. Service channel labels and
DNS-interest rows remain diagnostics rather than ranked clients. Detail
workbenches (`/traffic`, `/dns`, `/live` and their mobile/API variants) always
force the current Moscow day, while Dashboard/Clients/Reports use the prepared
`today`, `week` and `month` aggregate windows.

The Reports real/redacted preview displays one matching example from the prepared
traffic window, decorating only that row. It must not scan/count the raw workbench
tables or decorate a full workbench page just to display one record;
the export endpoints retain their independent reporting contract. Seeded browser
checks cover the paired fields, and the live performance gate covers cold Reports
rendering and sidebar navigation with the production evidence volume.

Derived-cache invalidation uses SQLite `data_version`, `schema_version` and
connection-local `total_changes()`, with distinct connection identities. It must
detect external commits and local updates/DDL without scanning retained history
or relying on row counts or timestamps that an in-place update might preserve.

Follow the [six-layer acceptance order](../../tests/README.md#traffic-layer-gates):
collection, normalization, prepared/API contracts, seeded GUI, production data and
production browser/performance. A passing later layer does not waive an earlier one.

A raw LAN source address in Top clients identifies an observed local source,
not the home public/WAN address or a verified person. `Observed` describes byte
evidence, not ownership or successful application access. DHCP hostnames are
untrusted naming hints; an operator-approved IP/MAC/profile alias in the private
registry supplies the verified name. Keep separate source keys even when DHCP
names coincide. Placeholder names such as `?` fall back to the source identity
on Dashboard, Clients and Channels, including retained history; changing the
display label must not change bytes or merge unrelated sources. Inspect current
DHCP/ARP together with the observation time before assigning an alias: a current
lease alone does not establish historical ownership after address reuse.

Default GUI destination labels prefer DNS/SNI/domain evidence and platform or
category labels. Raw IP addresses remain available in DNS answers, route
diagnostics, exports and raw evidence, but they are not used as primary
destination labels in Dashboard, Flow Explorer, Live, Clients or mobile lists.
For an IP-only observation, local network metadata may supply a provider
label. It cannot prove which domain the device visited. Raw IP details
remain in diagnostics.
Pseudo channel/accounting labels such as Home Reality ingress are route context,
not Top destinations.

Traffic-driven surfaces use one selected traffic window at a time. Dashboard
route analytics preserve the accounting invariant:

```text
Total = Via VPS + Direct + Unknown
```

`Mixed` rows are split only when explicit VPS/direct evidence exists; remaining
unproven bytes stay `Unknown`. Destination views keep concrete destination rows
separate from explicit unattributed buckets. Selected-client popular-sites views
rank byte-attributed destinations only; DNS query popularity is rendered in its
own selected-device DNS panel so query volume is not confused with traffic
volume.

The client lane layer is rebuilt after the normal traffic pyramid. It lets the
operator inspect client traffic by lane locally before changing GUI filters:
for example a device can have non-zero `all` traffic while `client_observed`
is small and most bytes sit in `service_system` or `unknown_review`.
The Clients page also renders selected-device drilldowns. Popular sites come
from byte-attributed client destinations, service/system sites remain separate,
and unmapped counter residual is shown as a summary rather than ranked as a
site. The separate Latest DNS domains block lists DNS query counts for the
selected device without turning those counts into byte estimates.

Apps groups all matching destinations for the selected device before paging
the app families. Named apps counts families with a usable match. For an
unfiltered device, unexplained counter volume stays `Other / uncategorized`.
Route, channel, confidence and class filters narrow the detail and exclude
the whole-device remainder. The DNS list counts queries independently.
Conflicting byte evidence retains its original values and a warning.

Before a full rebuild after either enrichment operation below, preview with
`npm run repair:aggregates -- --full --dry-run`. A full repair exits with
code 1 if retained sources cannot reproduce existing history. Inspect
`plan.gaps` and preserve the database. Only repair a narrower interval after
checking its source coverage. See [the data pyramid](docs/data-pyramid.md).

IP-only destinations can be enriched locally from an iptoasn TSV snapshot. For
the current IPv4 traffic, download `ip2asn-v4-u32.tsv.gz` and run:

```bash
cd modules/ghostroute-console/app
npm run import:iptoasn -- --file /path/to/ip2asn-v4-u32.tsv.gz --refresh-cache
npm run repair:aggregates -- --full
npm run verify:aggregates
```

The importer fills `ip_prefix_catalog` and `ip_enrichment_cache`, then the lane
read model maps IP-only destinations into conservative provider families such as
messaging, social, meeting, CDN/cloud hosting, vendor infra or generic network
provider. It does not call public APIs and does not change routing, blocking,
filters or facts.

For a one-off live review pass, an operator may also import a gitignored RDAP
review export into the same advisory cache:

```bash
cd modules/ghostroute-console/app
npm run import:rdap-review -- --file ../../data/review/rdap-enrichment.json
npm run repair:aggregates -- --full
npm run verify:aggregates
```

RDAP review imports are manual and local: they cache provider/category hints for
already observed IP destinations, but they do not add static routes, managed
domains, direct exceptions or blocking rules. Shared CDN/cloud ranges should
remain provider labels unless separate DNS or narrow service-owned CIDR evidence
justifies a routing catalog change.

Unknown or weakly classified destinations are reviewed through local files, not
manual per-flow GUI buttons. After rebuilding aggregates, export the queue:

```bash
cd modules/ghostroute-console/app
npm run export:review-queue -- --window today --limit 100
```

The command writes gitignored JSON and Markdown files under
`modules/ghostroute-console/data/review/`. These files include destination
addresses/domains, current lane/category hints, bytes, client counts and route
evidence defects. They are intended for offline/LLM-assisted classification;
stable findings should become deterministic local rules and then be verified
with `repair:aggregates` + `verify:aggregates`.

The collector stores timestamps in UTC and derives UI windows in Moscow local
time. `today`, `week` and `month` are rebuilt into prepared aggregate tables and
`traffic_window_snapshots` after each full collection. Dashboard, Clients and safe
report payloads must exist for `all`, `client`, `personal_cloud`,
`service_background` and `unclassified`; `all` must never be narrower than
`client`. Week/month request paths must read those prepared entities and must
not scan raw `normalized_flows`, `normalized_dns`, `events` or snapshot
payloads. If a prepared historical window is absent, the UI should render a
bounded empty/fallback state until the next collector rebuild rather than doing
heavy request-time work. The root Dashboard combines the prepared dashboard
window with lightweight shell summaries so cold opens do not rebuild full
health/alarm evidence on the request path. Mobile Traffic uses the fast
session list on every page, including an unfiltered first page. Detail links
carry session IDs, so filtering, paging and opening a row share one source.

The [VPS retention profile](docs/data-pyramid.md#compact-vps-profile) expires
superseded heavy traffic payloads after six hours. The full collector also
strips a latest traffic payload after 24 hours during a source outage. The
live collector expires its own snapshots after six hours. Light and live
polls refresh compact summaries while the full collector owns the detailed
history and storage maintenance.

Local full SQLite copies are disabled by default on the VPS
(`GHOSTROUTE_DB_BACKUP_MODE=none`) so the Console cannot duplicate a large
`ghostroute.db` onto the same small disk after every cleanup. In this disabled
mode, retention prunes existing local full DB copies to zero. Operators who want
same-disk safety copies must opt in with `GHOSTROUTE_DB_BACKUP_MODE=local_daily`;
retention then enforces max file count, max total bytes, and the disk guard
(`GHOSTROUTE_DB_BACKUP_MIN_FREE_BYTES` / `GHOSTROUTE_DB_BACKUP_MAX_USED_PCT`).
The collector also folds legacy `ghostroute.db.backup-*` files into the managed
`backups/` retention set. Durable production backup should live outside this
filesystem, for example a host-level encrypted backup or restic target.

Private client identity lives in gitignored
`modules/ghostroute-console/data/device-attribution.json`,
`modules/ghostroute-console/data/device-attribution.local.json` or the VPS
runtime data directory. Raw evidence keeps observed labels separately; Console
resolves stable display names through that private registry before grouping and
rendering. The registry may include `lan-host-*`, profile aliases, hostnames,
`ip_aliases` and `mac_aliases`; use the `.local.json` file for real household
addresses so private LAN/MAC data does not enter git.

Private routing-policy display state lives in the same gitignored data
directory as `policy-snapshot.local.json`, or in the file pointed to by
`GHOSTROUTE_CONSOLE_POLICY_SNAPSHOT_PATH`. It must contain only sanitized
selectors: friendly labels/profile names plus masked tokens such as
`ip-<hash>` and `mac-<hash>`. Console ignores raw MAC/IP/DNS values for display,
recomputes summary counts, and shows Channel B/C profiles as managed-split or
compatibility lanes without full-VPS support. The read-only Console deploy
renders this snapshot from the Ansible/Vault selected full-VPS variables before
syncing private Console data, so Settings does not depend on a manually-created
local JSON file.

LAN/Wi-Fi attribution is registry-first end to end. Router
`lan-device-counters-snapshot` emits the historical eight counter columns plus
optional MAC/hostname columns and an optional trailing LAN forwarding
counter. The `traffic-evidence` / `traffic-facts` client pipeline carries
flow/DNS identity hints such as `client_ip`, DNS qname/answer and route
evidence. Console prepared windows use those hints only to resolve rows to
explicit registry clients. Pseudo channels, DNS-interest rows, accounting
buckets without a registry client, and zero-byte rows are excluded from client
rankings and client APIs.

For a UI release, follow [Console UI release and Git rollback](docs/operator-runbook.md#console-ui-release-and-git-rollback).
The application and public mobile stylesheet must come from the same revision.
Keep the existing database and accounting history in place. Quarantining a
polluted database with `ghostroute_console_reset_db=true` requires separate
approval and starts collection from scratch.

## Local Development

GUI changes should be reviewed on a local seeded Console before any deploy. The
seeded database is synthetic, gitignored and lives under
`modules/ghostroute-console/data/gui-test/`.

```bash
cd modules/ghostroute-console/app
export GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test
npm run dev:gui
```

`dev:gui` rebuilds the test database before starting Next.js. Keep the test
directory selected for the local GUI and performance checks. Compare the same
seed on desktop and iPhone, including the first paint, selected flow, filters,
pagination and navigation through More.

Use the local UI to inspect desktop wide, laptop and mobile layouts. The seeded
data includes enough flows, DNS rows, clients, live events and dashboard
analytics to test pagination, filters, charts, horizontal scroll and mobile
pages without waiting for real snapshots. Seeding also rebuilds prepared
today/week/month traffic windows.

## Testing

The [Console testing guide](docs/testing.md) maps each check to its input,
expected output and failure owner. The [root bridge](../../tests/run-console.sh)
invokes the module scripts. Choose a layer from the repository root or use
the corresponding script from `modules/ghostroute-console/app`.

| Repository root | App directory | What it exercises |
|---|---|---|
| `./tests/run-console.sh --data` | `npm run test:data` | Unit fixtures, synthetic SQLite, timezone, aggregates, selectors and prepared reads without a browser |
| `./tests/run-console.sh --gui` | `npm run test:gui` | Standalone build, SSR, API and browser tests followed by performance checks |
| `./tests/run-console.sh --all` | `npm run test:gui:all` | Data and GUI stages in sequence |

Use `--smoke` for the CI browser subset, `--perf` for browser timing alone
and `--fast` for repository integration fixtures and a build. Install
Playwright Chromium and WebKit for the browser checks. Run suites one at a
time because they share the synthetic database and build directory.

Budget history groups the retained hourly rows by Moscow day, selected period
and traffic class. The chart can cover at most 14 days under the VPS defaults.
The VPS forecast uses up to 31 days of daily totals for the same class over
the billing cycle, independent of the history filter. It projects the mean for completed days to the actual cycle
length. A missing day or a new cycle produces no estimate. Reset days beyond
month end fall on the last day of that month.

`test:perf` is the only local Playwright suite with timing budgets. Public
operator-network or VPN curl timings are deployment diagnostics, not
deterministic Playwright gates.

Browser/frontend dependency updates are part of the GUI contract, not routine
lockfile churn. Any change to Next.js, React, Playwright, CSS/build tooling,
middleware, nginx, Caddy or the buffer proxy must preserve both browser editions:
desktop workbenches and the iPhone/Safari `/m` surface. Before release, run
the data and GUI stages below. After deployment, verify real collector output,
run the live performance playbook and perform a public WebKit/iPhone render
check. The mobile check must prove that `/` reaches `/m`,
critical mobile CSS is applied, `/m/live` renders the Client activity summary and
the mobile first paint does not depend on external render-blocking Next CSS/JS.

The live VPS performance gate uses the same
`tests/e2e/performance.spec.ts` against the deployed Console runtime. Run it from
the control machine after deploy/post-deploy verification:

```bash
cd ansible
ansible-playbook -e @group_vars/all.yml -e @group_vars/vps_stealth.yml -e @secrets/stealth.yml ../modules/ghostroute-console/vps/performance-live.yml
```

The playbook copies the current checkout's existing performance specs to a
temporary VPS workspace, starts an ephemeral Playwright sidecar on the VPS host
network, and points it at the local Console listener. It does not seed test data
or mutate Console runtime state; temporary npm/test artifacts are created under
`/tmp` and removed after the run. The Playwright Docker image is also removed
from the VPS host after a successful run so the live gate does not leave a
multi-gigabyte inactive image behind; set
`ghostroute_console_perf_cleanup_image=false` only for short-term image-cache
debugging.

`verify:timezone` protects UTC-storage/MSK-window math. `verify:aggregates`
checks that prepared windows exist and reconcile to dashboard attribution
coverage. `verify:post-deploy` is the runtime guard after a Console release: it
requires the latest full collector to finish cleanly, checks the required
Traffic Observatory snapshots, verifies class-aware prepared windows for
Dashboard/Clients/reports and enforces aggregate byte splits. `bench:dashboard`
reads Dashboard from prepared windows repeatedly and fails if request-time reads
regress. `report:db-size` prints SQLite table sizes for retention review.

For one local pre-deploy gate:

```bash
cd modules/ghostroute-console/app
GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test npm run test:gui:all
python3 -B ../tests/test-mobile-styles.py
```

## Deployment Notes

For presentation changes, record the previous revision in Git. Use the
[Console playbooks and Git rollback steps](docs/operator-runbook.md#console-ui-release-and-git-rollback)
to release both the container and the stylesheet read by the public proxy.
Both deploy and rollback require the local and public browser checks above.

For a running installation, use `deploy-readonly.yml --tags console_ui` with
`ghostroute_console_release_root` set to an extracted `git archive HEAD`. This
tag checks the export, syncs only the app and updates the build identity after
smoke. Follow with `expose-caddy-readonly.yml --tags console_mobile_styles` and
`-e ghostroute_console_preserve_mobile=false` for Git-only recovery. For an
older UI, restore the app files from Git while retaining these deployment
controls.

The full container playbook defaults to `ghostroute_console_preserve_release=false`.
It tags the previous image for the switch and smoke checks. To retain that
rollback image and save the sources, configuration and a consistent SQLite
copy, pass `-e ghostroute_console_preserve_release=true` to
`vps/deploy-readonly.yml`. Check [rollback space and restoration](docs/operator-runbook.md#space-for-rollback-copies)
first. Scheduled SQLite backups have their own policy and default to off.

The VPS deployment is still read-only from the Console perspective. It builds a
new Console image before replacing the running container, tags the prepared
image with the build commit, passes build metadata into the app, runs local
health/UI/API smoke and attempts rollback if smoke fails.

After deployment, wait for the startup queue to finish. Confirm the latest
full run completed with the required sources and that both short jobs
advanced. If automatic collection is disabled, use `npm run collector:once`
with the configured service identity. Run the following checks while idle.

```bash
npm run verify:post-deploy
npm run verify:aggregates
npm run verify:timezone
npm run bench:dashboard
npm run report:db-size
```

For the browser/API timing gate on the deployed VPS runtime:

```bash
cd ansible
ansible-playbook -e @group_vars/all.yml -e @group_vars/vps_stealth.yml -e @secrets/stealth.yml ../modules/ghostroute-console/vps/performance-live.yml
```

The live performance playbook removes its temporary Playwright Docker image
after a successful run. Disable that only temporarily with
`-e ghostroute_console_perf_cleanup_image=false` when debugging image startup or
pull latency.

The expected full collector set includes `traffic_summary`, `router_rollups`,
`traffic_evidence` and `traffic_facts`; the prepared `dashboard`, `clients` and
`reports_llm_safe` windows must exist for `all`, `client`, `personal_cloud`,
`service_background` and `unclassified`.

The dedicated public listener defaults to nginx on the configured non-443
Console port and proxies through a local buffering proxy to the Next.js
container. Caddy still owns certificate storage and the separate Reality/layer4
surface. Provider firewalls must allow the configured public TCP port; host UFW
alone is not enough if the cloud firewall drops packets before they reach the
VPS.

## Troubleshooting

If a page appears blank or much slower than usual, classify the failure before
changing runtime:

- slow TTFB on HTML suggests Console render, SQLite or snapshot path.
- fast TTFB with slow download suggests proxy, TLS, transport, MTU or client
  path.
- JS/CSS chunk failures suggest static asset, auth, proxy or browser cache
  handling.
- hanging `?_rsc` requests suggest Next.js App Router navigation/RSC behavior.
- fast API responses with stuck HTML suggest HTML streaming, proxy buffering or
  client transport.

Use the browser waterfall together with server-side curl baselines. If
server-local checks are fast but the operator browser is slow, change the public
listener/proxy/client path first, not Channel A/B/C, managed DNS, sing-box or
router firewall.

Detailed runbook:
[`operator-runbook.md`](docs/operator-runbook.md).

## Further Reading

- [Root GhostRoute README](../../README.md)
- [GhostRoute Console architecture](../../docs/ghostroute-console-architecture.md)
- [Monitoring principles](docs/monitoring-principles.md)
- [Data pyramid](docs/data-pyramid.md)
- [Database schema reference](docs/database-schema.md)
- [API contracts](docs/api-contracts.md)
- [Operator runbook](docs/operator-runbook.md)
- [Root test orchestration](../../tests/README.md)
- [Console post-MVP roadmap](../../docs/ghostroute-console-post-mvp-roadmap.md)
