# GhostRoute Console Data Pyramid

## Accounting and attribution boundaries

Router evidence polling runs every five minutes. Console waits fifteen
minutes after a full run before scheduling its next one. Summary and live
polling have their own timers and share the queue. A fresh summary alone
does not prove fresh destination detail. Source retention must cover
ingestion gaps. Polling can still miss short connections.

With the Compose default `GHOSTROUTE_COMBINED_TRAFFIC=1`, the full collector
calls `traffic-facts --json <period> --with-evidence` once. It separates the
embedded `traffic_evidence`, validates both reports and applies the same
traffic-origin cutoff before queuing either snapshot. A malformed pair fails
both reports without another evidence poll. Standalone collection with the
flag unset or disabled uses separate report calls.

### Late LAN polls across midnight

In the first Moscow hour, `traffic-facts --json today --with-evidence` can
include `previous_day` beside the daily v3 fields. It contains a start time,
complete poll counts, LAN flow facts and their own DNS links. The reader uses
the same RAM snapshot. It needs no further router command. Daily totals,
clients, coverage and embedded evidence keep their original time range.
Standalone daily reports omit the extra block.

The previous hour is a limit. Recovery also needs the sampler's `i1` interval
and its matching complete-poll count. The current status holds eight prior
counts. With continuous five-minute polls, a poll at 23:56 can still be
confirmed at 00:36 and normally expires at 00:41. A missing beginning, an
incomplete batch, a reset inside the interval or a newer local origin leaves
a gap. Never use a later DNS reply or route log to fill it.

Traffic Intelligence also marks polls from the last Moscow hour when it
imports a regular daily snapshot. A rebuild that runs after midnight can
then include them even if the next import skips those timestamps as already
stored. If the sampler clock runs ahead, the marker stays until the rebuild
cutoff is strictly later than the poll timestamp.

Install the compatible reader and Traffic Intelligence writer before the
sampler. Verify the first combined read after midnight against independent
counts, upload and download bytes per poll. On rollback, restore the sampler
first. Previously admitted facts keep their identifiers.

### Поздние опросы LAN на границе суток

В первый час по Москве комбинированная команда может вернуть блок
`previous_day`. В нём есть начало окна, число строк завершённых опросов,
факты LAN и их собственные DNS-связи. Данные берутся из того же снимка RAM.
Состав клиентов, суммы, покрытие и вложенные наблюдения текущих суток остаются
прежними. Обычная суточная команда этот блок не возвращает.

Предел поиска составляет один час до полуночи. Нужны границы интервала
`i1` и совпадение числа строк с записью о полном опросе. Сборщик помнит
восемь предыдущих опросов. При регулярном шаге пять минут опрос 23:56 ещё
можно подтвердить в 00:36. В 00:41 его квитанция обычно уже вытеснена.
Если начало неизвестно, пакет неполный, интервал пересекает сброс или
местная граница учёта новее, остаётся пропуск. Новые DNS-ответы и записи
маршрутов его не заполняют.

При импорте обычного суточного снимка Traffic Intelligence также отмечает
опросы за последний час московских суток. Пересчёт после полуночи учтёт их,
даже если следующий импорт пропустит уже сохранённые опросы. Если часы
сборщика спешат, отметка сохраняется, пока верхняя граница пересчёта
не станет строго позже времени опроса.

Сначала обновите чтение данных и импорт Traffic Intelligence, затем
сборщик. После полуночи независимо сверьте по каждому опросу число строк
и байты в обоих направлениях. При откате первым верните прежний сборщик.
Идентификаторы уже принятых фактов сохраняются.

The full, summary and live collectors publish one snapshot at a time. Each
stages a temporary file outside the JSON fallback selection, then commits the
snapshot ID and its normalized rows in one SQLite transaction. If staging or
normalization fails, the previous snapshot stays visible. The final JSON rename
follows the commit. If it fails, SQLite still has the complete new snapshot
and the collector reports a disk publication error. Check disk space and
permissions, then retry collection. A disk-only reader may still see the older
snapshot until a successful publication.

For a new snapshot the collector obtains the ID from the SQLite insert.
When `snapshots.id` uses `AUTOINCREMENT`, a committed ID cannot be assigned
again by that insert. The collector can therefore write its normalized rows
directly without searching every history table for an earlier copy. Replaying
an existing snapshot still clears its previous normalized rows inside the
transaction. Older schemas that can reuse IDs keep the same cleanup.

Prepared Dashboard rankings use measured names before display limits.
Provider labels are separate estimates in the detailed IP views. The collector and
Dashboard fallback share the app-ranking function. These enrichments never change
volumes, assign residual bytes to popular apps, or turn unknown route evidence into
known zeroes. Mobile Apps' DNS list reads DNS evidence, not the application byte list.

Facts may declare `measurement_role` (`volume` or `detail`), measurement scope,
and UTC interval bounds. Volume counter facts with
`destination_kind=unattributed_counter` contribute to totals without becoming
destinations. Covered connection samples contribute to destination detail only.
The reader applies interval ownership to retained legacy samples as well, so a
new complete counter does not add the same sampled bytes twice. Uncovered
samples remain partial evidence. LAN counter intervals are emitted by the source
instead of being used only as route-allocation weights.
Five-minute volume and destination rows use the route implied by the measured
byte split as part of the grouping key. Different source labels that resolve
to the same route share a single row and retain their combined bytes.
Live LAN and profile reads use a temporary copy and append a fresh counter
endpoint. A containing counter interval supersedes its earlier partial
observations; adjacent intervals remain additive. All-lane client summaries
read the total pyramid, while destination lanes retain their partial coverage.
Each [completed proxy stream](../app/tests/measurement-roles.test.mjs) contributes
its bytes once per fact ID. Streams with identical or nested intervals remain
independent. Their intervals cannot suppress other observations, including
when replaying older records identified by stream evidence or allocation basis.

An interim reading can straddle the boundary between two newer counter
deltas. [Counter ownership](../../traffic-intelligence/lib/accounting/counter-ownership.mjs)
requires continuous coverage in the same series. A chain from one later
publication can cover the entire old interval. If one half of a pair is
published again, the two later deltas must share a boundary and the first
must start at the old baseline. A gap or a change of source cannot establish
replacement. Keep the underlying facts for diagnostics.

Route diagnostics aggregate five-minute records into hours, then days.
Weeks and months both read days. If older child records have expired,
the writer applies the change of the replayed children to the retained
parent. A replay with identical input adds zero. Expired timestamps cannot
be reconstructed from a total.

Промежуточный замер может пересекать границу двух более поздних дельт.
Для его замены нужна непрерывная цепочка одного счётчика в более позднем
снимке. После повтора одной части пары допускаются две более поздние
дельты с общей границей и совпадением начала первой дельты с началом
исходного замера. Пропуск или смена источника исключают такую замену.
Исходные факты сохраняются для диагностики.

Для диагностики маршрутов сборщик сворачивает пятиминутные записи в часы,
затем в дни. Из дней отдельно формируются недели и месяцы. Если часть
старых записей уже удалена по сроку хранения, к сохранённому итогу
прибавляется изменение за пересчитанный период. Повторный запуск с теми же
данными даёт нулевую поправку. Точное время удалённых наблюдений из суммы
восстановить невозможно.

### Verification at the retention boundary

Both `verify:aggregates` and `verify:post-deploy` compare the total
pyramid with the `all` lane in one
SQLite read transaction. They sum integer bytes for each UTC bucket and check
both its presence and its exact sum at each granularity. A missing bucket on
either side fails even at zero bytes. Opposite errors in different buckets
cannot cancel each other.

The [compact VPS profile](#compact-vps-profile) expires each total and its
`all` lane in one transaction. Both checks require an exact match for every
retained bucket. There is no older lane-only prefix in this profile.

With the legacy policy, the total tables default to eight days for five-minute
buckets, 35 days for hourly buckets and 90 days for daily buckets. Lane rows
can remain for 90 days.
For a shorter total retention setting, the checks exclude only lane buckets
strictly older than both the configured cutoff and the earliest retained total
at that granularity. A bucket exactly at the cutoff still counts. Every
retained total must match, even if it predates the cutoff. The checks reject
unmatched newer buckets and a nonempty lane with no corresponding totals.
Weekly and monthly comparisons cover all retained buckets.

The aggregate check prints excluded bucket counts by granularity. The
post-deployment JSON reports them in `excluded_lane_buckets`. These counts
describe older retained rows. Neither check deletes history or starts repair.
Before any repair, confirm source coverage and take a checked backup. A full
rebuild from shorter-lived raw data can discard otherwise valid history.

### LAN identity and counter continuity

The [client traffic guide](client-traffic.md#identifying-a-lan-source)
describes the address and measured channel used to match cumulative LAN
readings. A redacted report position can change between snapshots. It must
never restart the byte sequence or establish a network alias for an
address-keyed observation. Explicit profile identities retain their own keys.

### Interval ownership

The rebuild range expands to the latest counter snapshot's original interval
start, including superseded partials older than the normal rolling horizon.
Interval ownership includes the source counter identity (such as the observed
client address), so two interfaces mapped to one operator device remain additive.

Connection counts do not allocate profile bytes to destinations or routes.
Profile counters for every supported channel are volume-only evidence until
matching byte observations exist. Retained connection-share estimates preserve
their original profile volume as unattributed bytes; their fabricated app and
route split is excluded, and a new counter for the same sample supersedes them.

Dashboard Top clients uses all client bytes in the selected window and class.
Top destinations and Top app families use the full flow-detail byte count
for that selection, including IP-only rows that lack a name. The prepared
Dashboard window stores `detailCoverage` before limiting either ranking.

| Field | Bytes counted |
|---|---|
| `detailBytes` | All measured flow detail in the selection, excluding volume-only counters |
| `destinationBytes` | Detail with a concrete name from a domain or SNI |
| `appBytes` | Named detail matched to a client-facing catalog family |

Each coverage ratio uses `detailBytes` as its denominator. The two matches
can describe the same bytes and cannot be added together. The visible shares
may sum to less than 100%. Each bar compares its row with the largest visible
value on that card.

IP-only estimates, shared answers and provider labels stay out of both
ranking numerators. They remain visible as measured bytes in the denominator
and may have a separate provider hint in detail views. The
[offline diagnostic](../../traffic-intelligence/README.md#traffic-coverage)
also measures catalog matches among DNS-named bytes. Its LAN flow window can
differ from a selected Console window and does not include SNI-only matches.

Byte confidence and app-match confidence are independent. Provider metadata
can give a coarse label without establishing an exact application. A connection
event with no byte measurement contributes no volume and remains distinct
from a measured zero. A missing denominator leaves the share unavailable.

Traffic-active stable profile identities remain eligible for client rankings
without an operator alias. Missing ownership is a review state, not a reason to
drop bytes. Router summary, prepared client evidence and destination evidence
are exposed together with their measurement scopes. They must not be silently
scaled to a shared total when their coverage differs.
Verification compares inventory to the same-scope prepared client evidence and
compares every all-lane layer exactly to its total pyramid, rather than requiring
all-channel client evidence to equal a LAN/Home Reality-only summary.
Local aggregate validation and the post-deployment gate share that same volume
contract. Neither gate requires partial destination coverage to equal total
profile traffic; both reject any disagreement between total read models.

Dashboard totals and the complete client list use one selected client-volume
model across channels. The daily cumulative chart uses the same source selection
with retained time buckets and counter intervals. Destination-detail buckets,
including unattributed destinations, cannot become a second copy of volume.
Client totals are computed before display limits or pagination. Unregistered
measured identities remain visible in the attribution queue. A registry primary
channel never replaces the measured access channel.
Prepared identities are also stable on the read path: newer inventory hints may
be applied during the next accounting rebuild, but the GUI cannot merge disjoint
prepared rows by taking their maximum and thereby erase measured bytes.
Current channel totals and channel-client rankings are prepared from that same
source selection and reused by desktop and mobile selectors; their sum equals
the all-client total for the same period and class.

The chart does not spread a daily total into fabricated hours, fill future hours
with zero, or rescale historical route components. Its filled area ends at the
last observation. A router-summary-only chart is a fallback when no client-volume
evidence exists; that narrower summary remains separately labeled as diagnostic
coverage when client evidence is present.

Client site evidence retains original measured and source-estimated byte rows.
DNS query counts never allocate the unexplained byte remainder. Unexplained
traffic is a separate residual; excess evidence is flagged as a conflict and
is not reduced proportionally. The Dashboard coverage panel distinguishes the
router summary from client and destination evidence.

Calendar-month windows read daily buckets from the beginning of the month and
use hourly/five-minute buckets for the current day. Weekly buckets that begin
outside the month cannot represent its initial partial week. Channel History
uses the selected period and does not treat absent day rows as measured zero.

Channel totals, client rankings within a channel, and daily channel history read
the total traffic pyramid. Destination-lane rows are used for app evidence only;
the absence of a destination must not erase measured channel bytes.

Device summary counters and traffic-fact client sums are different sources.
Only summary samples participate in summary-counter deltas. A conflicting
incremental route split is left unattributed rather than exceeding the observed
increment. This does not resolve missing baselines or counter resets; those
intervals still require coverage-aware accounting.

The source counter reader sums adjacent non-negative increments. One sample
reports a missing baseline; a decrease reports a reset gap and does not turn
the new lifetime value into proven window traffic. Summary warnings expose
these incomplete intervals. An unrecoverable gap is not reconstructed from
destination popularity or DNS counts.

GhostRoute Console must not rebuild a data warehouse during deploy, restart or
ordinary UI navigation. Large raw tables are troubleshooting input, not the
steady-state read path. The steady-state path is a prepared aggregate pyramid
with small watermarked chunks.

Normalized facts can outlive their archived source JSON.
A new snapshot may be partial or empty and therefore does not revoke earlier
observations. Rebuilds deduplicate their union by stable fact identity, with
the latest observation replacing the same identity. Expired raw evidence still
follows normal retention; this does not reconstruct already deleted history.
The normalized-flow copy is also replaced by fact identity using an indexed
lookup, so replaying a full snapshot does not append another copy of every flow.

### DNS on repeated samples

A witnessed connection can carry an original DNS answer as
`connection_start`, `medium`, `approximate_ts`. An original timestamp and
the same stream key are mandatory when a stream key is present. A replay
may preserve that proof or an exact DNS link only on the same fact, sample,
client, address, channel, time, protocol, port and directional totals.
A rejected descriptor, differing stream or conflicting DNS set prevents
reuse. A later lookup cannot retroactively name a previous connection.

An independent `connection_host` identifies the observed endpoint without
adding a query. If multiple eligible DNS names agree on an app, a
`dns_consensus` portion is counted only in application views. Its address
remains unnamed. Both signals survive repeated import and aggregation.

The five `client_destination_traffic_*` levels and
`client_destination_by_lane` have an additive `app_evidence_json` column.
Its empty default allows existing rows and older writers to remain valid.
Each exceptional portion carries its own bytes, route components, flow
count, family and last observation. Rendering splits the parent into
portions and a remainder without increasing the parent volume. See
[client traffic](client-traffic.md), [replay tests](../app/tests/flow-dns-retention.test.mjs)
and [SQLite reconciliation](../app/tests/app-evidence.test.mjs).

### DNS query counts

The [DNS rebuild and repair checks](../app/tests/repair-history.test.mjs) use
UTC event time, falling back to collection time if absent. Rolling rebuilds
read the entire first five-minute bucket and exclude events at the end time.
Console reads `normalized_dns` first and uses `dns_query_log` only when the
range has no normalized rows. An identical hourly report row with a timestamp,
client address, domain and both window bounds counts once across snapshots.
Individual queries in the same second remain separate. These counts describe
DNS activity and never allocate bytes to applications.

## Goals

- Keep client traffic accounting correct while avoiding request-time raw scans.
- Make deploy/startup fast: verify existing chunks, catch up only missing gaps,
  and leave large repair work to background jobs.
- Keep `today`, `week` and `month` filters available from prepared data.
- Bound disk use: raw rows are short-lived; aggregates carry the UI history.
- Prefer client traffic. Service/background evidence is retained for diagnostics
  and attribution gaps, not ranked as client traffic.

## Schema and accounting boundaries

Schema v12 is the aggregate reset boundary. Schema v13 introduced
`traffic-facts` v3 fields, raw `traffic_evidence` snapshots and dry-run filter
scaffold tables. Schema v14 is an idempotent guard that keeps fresh and migrated
DBs aligned for route/accounting metadata, detailed DNS links and fact lookup
indexes. Schema v15 adds local interpretation and v16 records the client lane
layer. The [database reference](database-schema.md) covers both initializers
and the separate compact maintenance table. Quarantined older aggregates
remain for audit only. Current sources include

- router edge rollups for independently scoped LAN/Wi-Fi diagnostics;
- `traffic_evidence` for raw flow/DNS/route evidence;
- `traffic_facts` v3 for measured volume, separate destination detail, DNS links
  and route/accounting metadata;
- `traffic_attribution_gaps` for attribution debt;
- DNS facts for factual DNS views and DNS pyramid chunks.

Synthetic accounting buckets and attribution gaps are not normal client rows.
They may appear in coverage and Needs attribution, but not in Top clients or
normal destination rankings.

## Layers

The diagram shows the default VPS collection path. Each snapshot commits
independently. The fallback applies only when the rebuild range has no facts.

```mermaid
flowchart TD
  Report["traffic-facts v3 with embedded evidence"] --> Check["Validate both reports and apply cutoff"]
  Check --> Raw["traffic_evidence snapshot"]
  Check --> Facts["traffic_facts snapshot"]
  Facts --> Rows["Normalized observations"]
  Rows --> Total["Client volume"]
  Rows --> Detail["Destination evidence"]
  Router["Router five-minute totals"] -.->|Empty fact range| Total
  Total --> All["Matching all-lane totals"]
  Total --> Daily["Daily totals up to 31 days"]
  Daily --> Budget["Budget forecast"]
  Detail --> Classified["Classified lanes and destinations up to 14 days"]
  Total --> Windows["Prepared dashboard and client windows"]
  Detail --> Windows
```

```text
router edge rollups / traffic_evidence / traffic_facts snapshots
  -> traffic facts feed the volume and destination pyramids separately
  -> router five-minute totals provide a fallback for an empty fact range

client_traffic_5min / client_destination_traffic_5min / dns_log_5min
  -> fine current-day chunks

client_traffic_hourly / client_destination_traffic_hourly / dns_log_hourly
  -> built from 5-minute chunks

client_traffic_daily / client_destination_traffic_daily / dns_log_daily
  -> built from hourly chunks

client_traffic_weekly / client_destination_traffic_weekly / dns_log_weekly
  -> MSK Monday-start chunks

client_traffic_monthly / client_destination_traffic_monthly / dns_log_monthly
  -> MSK month-start report chunks

traffic_window_snapshots
  -> small prepared payloads for today/week/month

console_page_summaries
  -> small prepared Health/Live/mobile first-screen payloads

client_traffic_by_lane / client_destination_by_lane
  -> GUI-ready client lane summary and destination drilldown

client_route_evidence_defects
  -> GUI/review-ready route proof defects by client and destination
```

`client_traffic_*` tables are compact totals and do not contain
`destination_key`. Destination breakdown lives in
`client_destination_traffic_*`. This prevents Top clients from being multiplied
by destination cardinality while keeping destination attribution available.

`client_traffic_by_lane` and `client_destination_by_lane` are the client-centric
Traffic Intelligence view over those destination chunks. They group traffic by
`traffic_lane`, `dns_category` and `decision_hint` so Clients/Intelligence can
show all observed traffic, service/system traffic, privacy-risk traffic,
shared/CDN infrastructure and unknown/review traffic without rescanning raw
facts on request. They are rebuildable read models, not a second ledger.

`client_route_evidence_defects` is the matching diagnostics view for route
proof quality. It keeps destination addresses/domains next to
`route_evidence`, `intended_route`, `route_verification` and the byte split, so
route-unknown problems can be reviewed separately from content classification.

For high-volume unknown classification, Console exports local review files from
the read models:

```bash
cd modules/ghostroute-console/app
npm run export:review-queue -- --window today --limit 100
```

The files land in gitignored `modules/ghostroute-console/data/review/` as JSON
and Markdown. They are the handoff point for offline/LLM analysis; the GUI
should primarily display/filter the queue, while durable decisions become local
deterministic rules and are rechecked by rebuilding aggregates.
The same export includes a Device Inventory review queue. Raw-IP sources,
service/system sources, stale historical observations and low-signal active
rows are review states, not automatic delete decisions.

## Window Planning

Prepared windows are composed from the coarsest accurate chunks:

- `today` uses five-minute chunks from the hour containing the start of the
  recent interval (`GHOSTROUTE_PREPARED_FINE_HOURS`, default two hours),
  clamped to Moscow midnight. Earlier hours today use hourly chunks.
- `week` adds daily chunks from Monday through yesterday.
- `month` adds daily chunks from the first of the month through yesterday.

Weekly and monthly rollups remain available for reports while retained.
The UI reads the prepared month without substituting whole Monday-start weeks
at a calendar boundary.

### Daily client counters / Дневные счётчики клиентов

The writer selects volume per Moscow day, client and channel. It reads
trusted device deltas for today once, keeps their actual observation times
for the chart and stores only their totals in `client_counter_daily` within
the publication transaction. Multiple source addresses belonging to the
same client and channel contribute their own deltas. Replaying a day replaces
that day's selection. No raw samples or destinations enter this table.

The Clients view displays the prepared amount for its selected traffic
class, including an explicit zero. Channel application rankings use prepared
clients for the selected period. Both verification commands compare device
volumes, route splits and channel totals when the time range, publication
and class match. This catches switches of source even if each individual
view balances internally.

For completed days a saved counter replaces matching client volume.
A covered personal-cloud measurement remains available under its own filter.
Other days and channels use their own facts. Older days without a saved
counter keep their original daily totals. Destination evidence and the raw
pyramid are unchanged. A whole-network summary without client ownership
can only supply a fallback for the unfiltered Today view.

Daily channel history and completed days for the budget forecast use the
same precedence. Historical hourly charts still show the observed hourly
samples. A daily total cannot determine the missing hourly distribution.
An explicit history reset clears the counter table. Routine raw retention
and bounded repairs preserve closed days.

Сборщик выбирает источник объёма отдельно для каждых московских суток,
клиента и канала. Он один раз читает доверенные приращения за сегодня.
Время замеров используется для графика. В той же транзакции в
`client_counter_daily` сохраняются только итоги счётчиков без исходных
снимков и направлений. У одного клиента может быть несколько исходных
адресов, приращения по каждому учитываются один раз. При повторном
расчёте обновляется выбор только за пересчитываемый день.

В карточке клиента для выбранного класса отображается подготовленная
сумма, включая явный ноль. Рейтинги приложений по каналам используют
список клиентов за выбранный период. Обе команды проверки сверяют суммы по
устройствам, маршрутам и каналам, когда совпадают границы, время публикации
и класс. Проверка обнаруживает смену источника даже при корректных суммах
внутри каждого окна.

За завершённые дни сохранённый счётчик заменяет соответствующий объём
клиента. Перекрывающиеся данные личного облака доступны в своём фильтре.
Старые дни без сохранённого счётчика сохраняют прежние дневные итоги.
Направления и исходная пирамида измерений остаются без изменений.
Общая сводка без привязки к клиентам применима только к итогам за сегодня
без фильтра.

Для дневной истории каналов и завершённых дней прогноза бюджета действует
тот же приоритет. Исторический почасовой график показывает имеющиеся
часовые замеры. По суточной сумме нельзя восстановить недостающие часы.
Явный сброс истории удаляет дневные счётчики. Плановая очистка исходных
данных и пересчёт ограниченного периода сохраняют закрытые дни.

`Flow Explorer`, `DNS Query Log` and `Live` are detail workbenches, not
historical aggregate surfaces. They always force `today` on the server,
including mobile pages and `/api/flows`, `/api/dns`, `/api/live` and
`/api/live/stream`.

## Traffic Classes

The traffic-class contract is:

- `client`: user-meaningful traffic such as sites, apps, messaging and torrents.
- `personal_cloud`: iCloud, Drive, Photos, Dropbox, OneDrive and similar sync or
  backup traffic.
- `service_background`: DNS resolver, router control-plane, OS connectivity
  checks, telemetry, updates, analytics, CDN-only infrastructure and probes.
- `unclassified`: insufficient evidence, IP-only gaps or accounting debt.

Default client views prioritize `client + personal_cloud`. Service/background
and unclassified traffic stay visible as diagnostics and coverage debt.

## Client And DNS Policy

Top clients ranks measured device or profile identities for the selected
window. A stable identity can have measured traffic before an operator
assigns an alias. Service labels and DNS queries alone never create a
ranked client.

Device Inventory is a union view, not a direct dump of the prepared `clients`
payload. It combines active prepared rows, client lane/destination aggregates,
historical normalized devices and the private device-attribution registry.
Default inventory pages show traffic-active rows for the selected window,
including unresolved active rows as Needs attribution; inactive registry rows
are hidden until the operator enables `showInactive=1`.
Rows resolved through the private registry use the canonical registry label and
device type. Unresolved IP-only LAN sources remain attribution debt as Unknown
LAN devices, with the raw IP preserved in evidence fields rather than promoted
to a trusted client name.

DNS Query Log is factual evidence. DNS rows may be visible even when the source
is not yet registry-attributed. Prepared DNS windows resolve raw IP,
`lan-host-*`, hostname/MAC and private-registry aliases through the same
canonical client resolver used by flow and destination rows, so DNS evidence
and byte rows for one physical device land on the same `client_key`.

Dashboard and mobile Home share a prepared destination ranking. Apps and
Clients read evidence for an individual device. The device total comes from
the volume pyramid. Destination rows explain only the observed portion.

For a selected device, Apps filters destination rows by route, channel,
confidence and traffic class before grouping all matches into families.
Pagination applies after grouping. Named apps excludes unknown families and
residuals. The named group includes estimates and provider families. Read
the confidence and samples before interpreting a family as a specific app.
Unassigned is the difference between the family total across all
pages and Named apps. Only the unfiltered view can include the unexplained
whole-device remainder as `Other / uncategorized`. DNS query counts cannot
allocate those bytes. Never add synthetic `all` lanes to class-specific lanes.

When one registry client is seen through several lanes, channel labels are
normalized as a small deduplicated set such as
`A/Home Reality + Home Wi-Fi/LAN`. Compound labels from older prepared rows are
split before merging, so repeated evidence cannot grow into long synthetic
channel strings.

The shared `assertTrafficVolumeContract` gate requires exact agreement between
prepared Dashboard totals, the complete prepared client sum and the current-day
chart. Its route components must also sum exactly to total bytes. Independent
router summaries and partial destination evidence are not forced to equal that
all-channel client volume. Browser coverage additionally compares the Dashboard
API with every page of the Clients API.

Latest DNS domains orders device queries by recency and query count.
Service DNS stays excluded unless the operator explicitly enables it.

Unresolved loopback, router-local and private source addresses are not displayed
as normal clients. Registry-backed DNS sources use the canonical device label;
service/router DNS evidence is displayed as a service source and keeps raw
addresses only in detail/title evidence.

Destination rankings are built from destination-bearing chunks. Unknown or
accounting-only traffic contributes to coverage, not to concrete Top
destinations.

Client lane drilldowns are built from destination-bearing chunks plus
`destination_enrichment` and optional IP enrichment cache rows. If a destination
cannot be classified, the lane layer preserves it as `unknown_review` instead
of filtering it out. The synthetic `all` lane projects the total pyramid
for GUI filters and exact per-bucket volume verification. Its daily rows
follow the same billing retention as `client_traffic_daily`.

## Router Edge Rollups

The router edge layer is a bounded spool. Every five minutes,
`cron-traffic-evidence` samples LAN flows, DNS and route logs into RAM.
The separate `cron-traffic-snapshot` job launches `traffic-rollup-snapshot`
asynchronously over the last completed LAN sample. The rollup layer

- reads only existing accounting files such as `lan-flow-facts.tsv`;
- writes line-oriented `router_traffic_*` and `router_destination_traffic_*`
  chunks for `5min/hourly/daily/weekly/monthly`;
- writes `router_dns_*` status as `missing_source` when DNS source is not
  available on the router;
- exposes machine JSON through `traffic-rollup-export --json`;
- never changes iptables, NAT, REDIRECT, sing-box, dnsmasq, Channels A/B/C or
  managed-domain rules.

Router chunk starts are aligned to Moscow time: 5-minute buckets, `HH:00:00`,
MSK day start, MSK Monday week start and MSK month start.

Prepared Dashboard totals for every traffic class prefer the same selected
client-volume rows used by client rankings. Existing per-device summary counter
fallbacks are selected per client/channel and never added to overlapping facts.
The global LAN/Home Reality summary is not an all-channel denominator and cannot
replace that total merely because it is newer. Missing aliases do not erase bytes.

## Collector Contract

Normal collection has separate jobs:

- Router edge rollup: bounded async chunk building on the router.
- The VPS full collector uses normalized `traffic_facts` v3 for volume
  and destination evidence. Router five-minute totals supply volume only
  when the entire rebuild range has no facts. The collector updates
  fine buckets, rolls them up and rewrites prepared windows.
- Backfill/repair: rebuild missing or suspect historical chunks separately.
  Deploy/startup should not wait for full historical repair.

The rolling range for DNS and legacy sources starts at the later of Moscow
midnight and `GHOSTROUTE_ROLLUP_REBUILD_HOURS` hours ago (default six).
For current-day v3 traffic the writer also checks earlier buckets back to
Moscow midnight. A superseding counter can extend the range. In compact mode
an extension beyond raw retention falls back to today. After a gap that expires
every fine bucket but leaves daily totals, the writer keeps earlier billing days.

Traffic Intelligence processes each new fact and resolves identity, app
evidence, byte splits and overlapping counters before deciding what to reuse.
It compares ordered contributions and both stored five-minute outputs with
the previous signatures in `aggregate_state` under `client_traffic_inputs/all`.
A missing marker, changed input or damaged output forces reconstruction.
The writer always refreshes parent periods, lane enrichment and published
windows. All these writes and the new marker commit together. Historical
traffic repair invalidates the marker. When changing the meaning of a
contribution or the grouping rules, bump the signature version.

Для трафика v3 сборщик проверяет все интервалы текущих московских суток.
Скользящее окно DNS остаётся прежним. Сначала Traffic Intelligence определяет
клиента, приложение, маршрут и вклад пересекающихся счётчиков. Затем сверяет
подписи входных данных, итогов и назначений за каждые пять минут. При
расхождении или отсутствии подписи сборщик пересчитывает интервал.
Пропажа последнего факта также убирает его вклад в проверяемом диапазоне.
Сводки за более длинные периоды, классификация и данные для экранов
обновляются каждый раз в той же транзакции. При восстановлении истории
трафика подписи сбрасываются. При изменении правил группировки или состава
вклада нужно сменить версию подписей.

`aggregate_state(model, window_key, source_snapshot_id, built_until_utc, status)`
tracks 5-minute, hourly, daily, weekly, monthly, DNS and prepared-window layers.
Status values are `ok`, `partial`, `missing_source`, `fallback` and `error`.

Historical correction is explicit:

```bash
./modules/ghostroute-console/bin/ghostroute-console repair-aggregates --from 2026-05-07 --to 2026-05-08 --dry-run
./modules/ghostroute-console/bin/ghostroute-console repair-aggregates --from 2026-05-07 --to 2026-05-08
```

Date-only arguments are Moscow-day boundaries; `--to` is exclusive. Repair uses
retained facts only. If retention has removed the source, it records
`missing_source` and keeps existing aggregates.

For `traffic_facts`, both coverage checks and reconstruction use the normalized
event timestamp, falling back to collection time if the event has no timestamp.
The same rule applies to traffic-fact rows in the session fallback. A late
sample belongs to the interval in which the event occurred. Other flow sources
keep their collection-time semantics. A bounded repair replaces complete
five-minute buckets. If an ISO boundary falls inside one, preview and execution
report the expanded range and reconstruct the entire boundary bucket.

Preview a full rebuild with `repair-aggregates --full --dry-run`. Full mode
would replace all layers, including buckets outside any explicit date limits.
Preview and application use the same plan. The check compares retained traffic
volume, destination detail and DNS counts with each occupied canonical bucket
and checks that lane time buckets still have evidence. A decrease is treated
as incomplete coverage even if some samples remain in the same bucket.

Both invocations return a nonzero exit code and `plan.allowed=false` for
`missing_source` or `partial`. They preserve the entire existing pyramid.
`plan.gaps` lists the affected tables, number of buckets and outer timestamps.
An empty list can accompany a missing source or an excessive time gap at the
edge of the requested range. Review retention and source availability first.
For intentional corrections use a bounded repair after verifying the selected
interval. A full execution creates a SQLite backup before checking coverage,
even on refusal. A preview skips this backup. The rebuild commits all changes
together and rolls back on an exception.

## Retention

### Compact VPS profile

The VPS deployment sets `GHOSTROUTE_TRAFFIC_RETENTION_DAYS=14`. The collector
selects compact mode for integer values from 1 through 89. Compose also
supplies legacy per-table settings. The following limits take precedence
over longer legacy values in the deployed profile. Each full
collector applies rolling cutoffs in UTC and prunes coarse buckets by their
start time. A row exactly at its cutoff stays. Shorter configured raw or
five-minute limits still apply.

| Data | Maximum age with the VPS defaults |
| --- | --- |
| Live snapshots and superseded archive files | 6 hours |
| Latest traffic payloads and dashboard counter summaries | 24 hours |
| Raw service and unclassified facts, five-minute DNS | 24 hours |
| Raw client observations, event history and DNS links | 2 days |
| Five-minute traffic totals, destinations, lanes and route evidence | 3 days |
| Hourly, weekly and monthly buckets, DNS and remaining traffic detail | 14 days |
| Daily client totals, selected device counters and the matching `day/all` projection | 31 days |

The last exception covers the longest billing cycle. Daily totals have no
destination column. After day 14 the matching `all` lane drops its destination
list and count. Classified lanes, destination rows and DNS have no billing
exception. Monthly usage can therefore cover more days than the destination
breakdown or hourly chart. A missing completed day still suppresses the
forecast. A collector resuming after fine history has expired keeps previous
daily totals. It cannot reconstruct missing days from a new snapshot.

The short collectors apply only source-specific cleanup. The full collector
also clears old traffic payloads from SQLite, including a latest traffic source
older than a day. Cold non-traffic sources keep their latest payloads. Settings,
audit entries, applied decisions and reviewed candidates are outside the
traffic cleanup.

Once per Moscow day, the first available full writer from 04:15 inclusive
until 05:30 exclusive tries a truncating WAL checkpoint. A busy reader
defers the attempt to the next full pass in a maintenance window. On success
the writer reclaims up to 4,096 free pages on incremental-vacuum databases
and records the pass in `traffic_maintenance` in the same transaction.
Collectors enable incremental vacuum when they create an empty file. Existing
databases in SQLite's `NONE` mode reuse free pages internally. Changing that
mode requires a separately planned offline rewrite. The normal collector
never runs a full `VACUUM`.

The collector connections set SQLite's journal size limit to 64 MiB. This
limits the WAL retained after a reset. Active transactions and long readers
can temporarily keep a larger WAL. Neither the database nor backups have a
hard byte cap under this policy. Monitor free disk space and backup retention
separately. Increasing a limit later cannot recover expired rows.

### Legacy profile

Leaving `GHOSTROUTE_TRAFFIC_RETENTION_DAYS` unset preserves the independent
retention settings and the 90-day traffic ceiling. The main defaults are

- raw normalized client rows and client `traffic_facts`: about 7 days;
- service/background raw rows: shorter diagnostic retention;
- DNS link evidence: about 7 days;
- dry-run filter decisions: about 30 days;
- VPS five-minute traffic totals: about 8 days, five-minute DNS: one day;
- VPS hourly traffic totals and DNS chunks: about 35 days;
- VPS destination and lane tables: up to 90 days;
- VPS daily, weekly and monthly chunks: up to 90 days;
- heavy raw `traffic`, `dns` and `live` snapshot payloads: short
  troubleshooting window once newer payloads exist.

Router RAM and spool limits follow the separate
[Traffic Observatory policy](../../traffic-observatory/README.md#runtime-storage--artifacts).
The full collector prunes expired inputs and aggregates before rebuilding
prepared views, then reapplies aggregate limits to newly produced buckets.

## Rollback

`GHOSTROUTE_CONSOLE_USE_PREPARED_WINDOWS=0` is a diagnostic compatibility
switch. It must not become the production path for large databases, because it
allows request paths to revisit heavier selectors.
