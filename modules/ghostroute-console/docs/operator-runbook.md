# GhostRoute Console Operator Runbook

This runbook keeps the dense operational notes that used to live in the module
README. The README is the landing page; this document is the place to look when
debugging collection, browser loading, read-model freshness or public listener
behavior.

## Data Directory

Local development defaults to:

```text
modules/ghostroute-console/data/
```

VPS runtime uses:

```text
/opt/ghostroute-console/data
```

The collector writes raw JSON snapshots under `snapshots/` and an embedded
SQLite database at `ghostroute.db`.

The dedicated public listener defaults to nginx and proxies to
`/usr/local/bin/ghostroute-console-buffer-proxy` on the VPS. Caddy still owns
certificate storage and the separate Reality/layer4 surface. Legacy dedicated
Caddy Console blocks may remain only as rollback configuration and should be
removed or disabled while nginx owns the Console port. The dedicated Console
port is TCP/TLS only and uses nginx response compression plus a small TLS buffer
so larger HTML/JSON responses stay reliable over the operator network path;
browsers must not depend on HTTP/3/QUIC for Console access. Provider-level
firewalls must allow the configured public TCP port; host UFW alone is not
enough if the cloud firewall drops packets before they reach the VPS.

Mobile shared components use `app/public/mobile-components.css` in both the
Next.js bundle and the public proxy's inline first-paint stylesheet. Keep form,
channel card, traffic row and history changes in that shared file; adding styles
only to `globals.css` leaves the public mobile view incomplete when external
assets are removed. The mobile home links to the full history instead of
embedding a second long client/history list.
Its client-traffic KPI uses the same prepared channel totals as the channel list;
router-scope interface/route counters are not presented as an all-channel total.
The Reports page renders a bounded one-flow redaction preview from the fast
list reader and snapshot metadata. Full JSON/Markdown export is built only by
the explicit export API, rather than as a side effect of opening the page.
Flow Explorer initially renders 25 rows with its inline detail panel. Pagination
and explicit larger desktop page sizes remain available; the initial response
does not render extra rows hidden below the fixed-height workbench.

For a UI release, follow [Console UI release and Git rollback](#console-ui-release-and-git-rollback).
The container and the proxy load separate copies of the shared CSS. Verify the
public first paint even when the local app already looks correct.
For the named traffic bar on `/m/traffic`, run the seeded smoke test through
the local buffer proxy with external CSS blocked. Verify segment widths and
legend colors at a narrow viewport. The public delivery test checks the bar
when the current report contains the breakdown. A missing report cannot
verify that presentation.

## Internet and local network review

Read the network panel above the client charts on Dashboard or mobile Home.
Check the observation window under each status. For a provider comparison use
WAN download plus upload over the same time range. Compare raw bytes when
possible. Console displays powers of 1024 while some providers use 1000.
LAN covers only router-visible home-bridge IPv4 forwarding. A local copy
can bypass the router. A working DNS resolver cannot establish WAN volume.

An unavailable local reading can indicate older rules, an ambiguous hook,
or no earlier sample. The live summary pairs a current read with saved
baselines. If storage is read-only, check that the current day has a
baseline before interpreting the panel. Keep missing days visible and
follow [the measurement and rollback runbook](../../traffic-observatory/docs/traffic-observability.md#internet-and-local-network-counters).
Never run a mutating refresh to troubleshoot a failed storage device.

## Client traffic review

Open [Clients](client-traffic.md) on either layout. Select a client by its
inventory identity before comparing periods. Apps and Domains overlap.
Compare their measured rows to the same time range. Check client counters
and named flow evidence separately if the panel flags an excess. A shared
DNS address can carry a likely application even without a unique domain.

Run the [traffic quality checks](../../../docs/traffic-quality.md) before
publication. Verify a repeated import does not change totals, inspect the
observation time and confirm both tabs on the public mobile shell after
release. Before the first upgrade, keep a consistent SQLite backup and the
previous image. The six destination tables gain an `app_evidence_json`
column with an empty default. Existing rows remain readable. Check that
nonempty evidence parses and the app portions never exceed the parent
bytes, route splits or flow count. The previous application can read the
extended tables. Rebuilding buckets with the old writer drops their app
portions. Preserve newer facts when rolling back the image. No automatic
database restore or history rebuild is required.

## Device Attribution Registry

Operator-local client identity is stored in the same data directory as
`device-attribution.json`. It is intentionally gitignored runtime data: Console
uses it as the private authoritative client registry for stable labels, roles,
primary channel and explicit Channel A/B/C/LAN aliases. Dashboard, Traffic
Explorer, DNS Query Log, Clients, Live, Budget, Reports, Settings and JSON
endpoints all pass raw rows through the same resolver before grouping or
rendering client names.

Raw evidence still keeps the observed labels separately. New or unmatched
`mobile-source-*` counters remain diagnostics until the operator adds an
explicit profile, MAC or IP alias.

Observed LAN labels may be renamed in this private registry without changing the
router report format. For example, a stable `lan-host-*` alias can carry a
human device/owner label while the raw snapshot still preserves the original
observed id for audit.

Registry entries may also define a physical `device_key`, `device_label`,
`owner` and `device_type`. The Clients page renders that physical Device
Inventory first, then lists observed identities such as Channel A/B/C profiles,
LAN host ids, MAC/IP aliases and report-local redacted labels as evidence for
the selected device.

Home Reality report-local aliases such as `mobile-client-N` or
`report-mobile-profile-N` are not stable client identities. When a row carries a
stable `profile` such as `iphone-N`, Console resolves and aggregates by that
profile/registry entry and keeps the redacted report alias only as evidence.

`traffic-report` JSON rows carry evidence-contract fields such as
`canonical_hint`, `observed_label`, `redacted_label`, `identity_type`,
`matched_by`, `bytes_confidence`, `allocation_basis`, `counter_scope`,
`destination_class`, `destination_evidence` and `flow_group_key`. Console treats
these fields as evidence hints, while private ownership and physical-device
grouping remain in the operator-local registry.

## Collection Cadence

Real live tail collection is enabled with `GHOSTROUTE_LIVE_MODE=poll` plus
`GHOSTROUTE_LIVE_COLLECTOR_MODE=ssh|local`. If the live collector mode remains
`disabled`, `/api/live/stream` still serves the stored append-only events from
snapshots.

The VPS uses a dedicated forced-command key for read-only collection.
Light and live intervals start on completion. A successful full pass counts
its own running time toward the interval. The queue stays serial and leaves
at least a fifth of the interval idle between full jobs (three minutes at
the default, with a one-minute floor). A failure, skip or overrun waits a
full interval. A busy queue can delay the next launch. Missed ticks never
start catch-up jobs. Night runs from 23:00 to 06:00 Moscow time.

Check consecutive full completion and scheduling lines together. The queue
returns the completed job's own status and duration, including when another
caller joined that job. For a successful fourteen-minute run on a fifteen-minute
interval, the next delay should be 180 seconds.

Сверяйте соседние строки завершения полного сбора и назначения следующего.
Очередь передаёт результат и длительность именно этой задачи, в том числе
при повторном запросе. После успешного сбора за 14 минут при интервале
15 минут следующая пауза должна составить 180 секунд.

Полный сбор учитывает время успешной работы в интервале. При штатном
расписании между полными опросами остаётся минимум три минуты отдыха.
После ошибки, пропуска или превышения интервала сохраняется полная пауза.
Задания выполняются по очереди. В журнале `[collection-stage]` видны
название этапа, результат и длительность в миллисекундах. Сверяйте время
следующего запуска с возрастом наблюдения. При интервале 15 минут
десятиминутный допуск может истечь до следующей публикации.

| Job | Day interval | Night interval | Worker timeout |
| --- | --- | --- | --- |
| Light summary | 5 minutes | 30 minutes | 45 seconds |
| Full collection including Deploy Gate | 15 minutes | 15 minutes | 35 minutes |
| Live events | 10 minutes | 30 minutes | 30 seconds |

For a staged upgrade, verify the reader accepts `--json --health-only` before
switching the Console collector. Run `bash modules/ghostroute-console/tests/test-json-contracts.sh`
and the `combined-traffic.test.mjs` fixture first. Review any affected
[restricted reader hashes](../../../docs/console-router-ssh-access.md) separately.
Check `read_health` duration, checks and `traffic_summary_ref` across several
full passes. A missing, old, future or previous-day summary must leave the
reference null without a second traffic scan. Compare physical USB read and
write counters in matched windows of equal length and similar traffic.
Check for resets, I/O errors and available memory. Timing alone cannot measure
disk savings. Roll back the collector before the reader and retain the data.

При поэтапном обновлении сначала проверьте поддержку `--json --health-only`
у считывателя, затем переключайте сборщик Console. До этого выполните тесты
JSON и `combined-traffic.test.mjs`. Отдельно проверьте затронутые контрольные
суммы разрешённых команд. За несколько полных циклов сравните время
`read_health`, состав проверок и `traffic_summary_ref`. Если сводки нет, она
устарела, датирована будущим или вчерашним днём, ссылка должна быть `null`
без второго обхода журналов. Сравните счётчики чтения и записи USB за равные
периоды с похожим трафиком. Проверьте сбросы счётчиков, ошибки ввода-вывода
и доступную память. Одно ускорение проверки не доказывает экономию чтения.
Для отката сначала верните прежний сборщик, затем считыватель. Сохраните данные.

Deploy-gate CRIT output is stored even when the command exits non-zero, so
Health Center can show the exact deploy blocker. Deploy-gate JSON must carry a
`source.command`; the Console collector also applies a narrow compatibility
default for older live-check payloads that omitted `source`. If edge checks
report that Ansible or Vault is unavailable to the collector, run
`modules/ghostroute-health-monitor/bin/live-check --json --active-probe --deploy-gate`
from the trusted control checkout. Review its result independently before
deployment. Keep the collector's original status visible and leave control
credentials off the server.

Health Center derives the gate status from the full list before displaying
up to ten checks, with critical results first. Only the two edge checks
for the listener and public DNS with exact evidence `ansible_or_vault=missing`
can appear as **N/A**. The original collector status remains visible when it
differs. The deployment command still fails if it cannot verify the edge.

Health Center определяет статус по всему списку, затем показывает до десяти
проверок начиная с критических. Статус **N/A** при отсутствии Ansible или
Vault относится только к двум проверкам внешнего узла с точной причиной
`ansible_or_vault=missing`. Если исходный статус отличается, он виден рядом.
Перед выпуском выполните команду выше с управляющего компьютера. Недоступность
проверки там по-прежнему блокирует выпуск.

Collectors keep per-job locks to avoid duplicate runs and share a SQLite
writer lock while storing snapshots and rebuilding read models. Stale locks
are recovered by PID. Startup runs full, light and live collection in sequence.
The full worker has 35 minutes for collection and publication together.
Use `[collection-stage]` to separate elapsed milliseconds for report reads,
snapshot writes, read models, hourly aggregation, retention and storage.
Compare actual rest with observation age. A fifteen-minute interval cannot
guarantee a continuously fresh ten-minute release check. A visible source row can precede
publication of the prepared tables by several minutes. Verify that the
latest full run has a finish timestamp and the expected source counts.
For an existing deployment check `GHOSTROUTE_COLLECT_TIMEOUT_SECONDS` in
the service environment, which takes precedence over the image default.
During a full rebuild the window calculations share one in-memory lookup
per destination for local IP metadata. The next rebuild starts with an empty
cache so updated labels and missing entries are checked again.

The supervisor queues periodic jobs in arrival order. The light and live
budgets of 45 and 30 seconds begin when each worker starts. A full pass
can delay both polls, especially when the first schema check creates the
DNS and catalog indexes. A delayed poll can miss events outside the source
tail. Manual quick jobs wait up to two seconds for the writer and return
75 when busy. Compare lock ownership and worker durations with
`collector_runs.finished_at` and the latest timestamps for
`traffic_summary`, `live` and `traffic_facts` separately. A fresh summary
alone does not show that live events are current. Keep active locks intact.
For a one-off catch-up, wait for the writer to finish, then use the normal
`collector:live` or `collector:light` command with the configured service identity.
Confirm that the next scheduled snapshot also advances.

When diagnosing a slow Console, record whether aggregation is in progress.
Compare the same cold live API request with its `Server-Timing` phases,
then compare the catalog API with the rendered Catalog page. Repeat the
published performance suite after the writer is idle. Preserve failed
measurements and check both conditions before closing a latency issue.

### When Dashboard totals change

Desktop Dashboard and Mobile Home display the last published traffic window
at page load. Reload the page to read a newer window. Reloading leaves the
collector schedule unchanged. With the default interval, a successful full
pass from 10:00 to 10:03 can start its next pass at 10:15. If processing
again takes three minutes, expect new totals around 10:18 or later if another
job is running. See [timing examples](../../../docs/traffic-publication.md#reading-the-timestamps)
and [примеры расписания](../../../docs/traffic-publication.md#как-читать-время).

1. Open **Fresh** and compare **Traffic** and **Summary**. The header uses
   the newest source of any kind at render time. A light or live update can
   advance it while traffic totals stay unchanged.
2. Check `generated_at` on `/api/dashboard?period=today&trafficClass=all`
   against the prepared `dashboard/today/all` window. Compare
   `totals.observedBytes` with the desktop Route split and Mobile Home,
   allowing for display rounding. On a day change, check the window start.
   The prior window can remain visible until the first successful full pass.
3. If publication has stopped, inspect the latest full collector completion,
   errors and writer lock before requesting another run. A page refresh
   or `fresh=1` on the API cannot collect missing traffic facts.

The cumulative chart groups observations by Moscow hour. During the first
hour after midnight the point at 00:00 can change value several times
before a second point appears.

### Traffic quality before release

Open [Release Quality](../../../docs/release-quality.md) on either traffic
page. Verify the displayed revision against the activated build and use
`node bin/release-quality.mjs status` in the worker. A healthy container
can be waiting for a complete window. Check the [five-minute reader](../../../docs/traffic-publication.md#two-clocks)
and the time of the last verified poll. A successful full collection alone
cannot establish that the worker received all nine receipts.
[Инструкция на русском](../../../docs/release-quality-ru.md).

Run `./tests/run-traffic.sh --quality` from the trusted control checkout.
Check the machine status and both coverage ratios. A fresh Console header
cannot establish that the DNS links are usable. See the
[accounting and coverage decision](../../../docs/traffic-quality.md)
for the sample window, thresholds and stop conditions. The [coverage
history report](traffic-coverage-history.md) gives daily and weekly
diagnostics and flags incomplete retention.

### Bounded traffic collection

The router samples LAN, DNS and route evidence every five minutes. Its
[RAM windows](../../traffic-observatory/README.md) are volatile. Deploy the
[two fixed reads](../../../docs/console-router-ssh-access.md#dns-and-route-evidence-in-ram)
and samplers before the VPS report helpers. Deploy `traffic-facts` before
enabling `GHOSTROUTE_COMBINED_TRAFFIC=1` (the Compose default). The full collector requests
`--with-evidence`, validates both parts, applies the same reset cutoff, then
stores the usual two snapshots in separate SQLite transactions. A malformed response fails both reports
without a second router poll. To roll back, set the flag to `0` and recreate
only Console before restoring the old facts command. Leave RAM access and
both traffic-origin markers intact.

Compose sets `GHOSTROUTE_TRAFFIC_RETENTION_DAYS=14`. The full collector rotates
superseded `traffic_evidence` and `traffic_facts` JSON files after two hours
when the previous path is recorded and the newer file is present. It writes
compact JSON. Other raw files and heavy SQLite snapshot payloads expire
after six hours. During a source outage
the latest traffic observation lasts at most one day.
See the [retention and disk checks](../../../docs/maintenance-and-retention.md).

В компактном режиме на VPS заменённые файлы фактов и свидетельств трафика
хранятся два часа при наличии новой копии и записи старого пути в SQLite.
Обычный срок для других файлов и содержимого снимков в SQLite составляет
шесть часов. При недоступности источника последний снимок трафика сохраняется
до суток. Ротация выполняется автоматически при сборе.

Small `traffic_summary` payloads retain one day for independent counter diagnostics
and summary-only chart fallback. The normal Dashboard chart follows the same
prepared client-volume sources as its KPI and complete client list, including
channels outside the LAN/Home Reality summary. Run
`node --test tests/dashboard-volume-contract.test.mjs` and the seeded
`tests/e2e/dashboard-volume.spec.ts` checks when changing this source selection.
Normalized detail lasts at most two days, fine traffic buckets three days
and fine DNS buckets one day. Hourly and coarser detail expires within 14 days.
Daily client totals and their matching `all` rows last up to 31 days.
The Budget chart uses retained hourly history, while its forecast uses
completed daily totals. Check the full
collector's maintenance result and `traffic_maintenance.completed_at` after
the first [nightly window](../../../docs/maintenance-and-retention.md#console-traffic-policy)
following deployment. A busy checkpoint retries on the next full run inside
04:15–05:30 Moscow time. If an entire window is missed, inspect collector
cadence and long read transactions. Expiration continues during the day. Full local
SQLite safety backups are disabled unless explicitly enabled with
`GHOSTROUTE_DB_BACKUP_MODE=local_daily`. In disabled mode, retention removes
existing local full DB copies instead of preserving one large same-disk file.
When local backups are enabled, the collector keeps them under `data/backups/`,
moves legacy root-level `ghostroute.db.backup-*` files into that managed set,
and enforces max count, max total bytes and disk guards before creating a new
copy. Raw normalized
traffic, DNS, event and route-decision rows are bounded by the raw retention
window; service/background traffic can be pruned sooner than client traffic.
The six-hour archive limit includes `traffic_evidence`, `traffic_facts` and
`router_rollups`; keeping these duplicated payloads for the full detail window
can consume much of a small VPS disk. Historical snapshot metadata remains under
the ordinary raw retention policy. Normalized catalog and health rows also expire
under that policy, preserving the latest source rows. The live collector stores
normalized events in SQLite; the per-poll raw
JSON is only short-term troubleshooting material.

## Read Models And Accounting

To check the last completed traffic projection, run this query on a read-only
connection. It returns counts only. A cold start or late corrections can
legitimately give zero reuse. Compare the publication time with the latest
successful collection. Retained buckets keep their original write time.

Эта проверка через подключение только для чтения показывает количество фактов
и интервалов последнего расчёта. Первый запуск и поздние исправления могут дать
ноль повторно использованных интервалов. Для проверки свежести сопоставьте
время публикации с последним успешным сбором. Сохранённые интервалы остаются
с прежним временем записи.

```sql
select built_until_utc, json_extract(detail_json, '$.factCount') as facts,
       json_extract(detail_json, '$.inputBuckets') as buckets,
       json_extract(detail_json, '$.reusedBuckets') as reused
from aggregate_state
where model = 'client_traffic_inputs' and window_key = 'all' and status = 'ok';
```

Compare writer RSS, available memory, swap reads and writes, and request
latency over three complete cycles. Compare equivalent phases, including idle
intervals. Occupied swap alone cannot establish active paging.

За три полных цикла сопоставьте RSS сборщика, доступную память, объём чтения
и записи в swap и задержку запросов. Сравнивайте одинаковые этапы и периоды
покоя. Объём занятого swap сам по себе не показывает интенсивность подкачки.

The observability read models are bounded caches for the Console UI: by default
they keep the most recent 5,000 flow rows, 20,000 DNS rows, 10,000 live DNS
rows, 5,000 device rows and 2,000 alarm rows while raw snapshots remain under
the normal retention policy.

Quick collections update their source rows and compact summaries in one
transaction. The full collection rebuilds the detailed SQLite read models,
including
`flow_sessions`, `dns_query_log`, `device_inventory`, `alarm_events`,
`client_traffic_5min`, `client_traffic_hourly`, `client_traffic_daily`,
`dns_log_5min`, `top_clients_window`, `top_destinations_window`,
`traffic_window_snapshots`, `console_page_summaries`, `read_model_state` and
non-secret `console_settings`. These tables feed `/api/flows`, `/api/dns`,
`/api/alarms`, Flow Explorer, DNS Query Log, Alarm Center, Dashboard, Clients and
the compact mobile Health/Live shells while preserving the normalized source
tables as the collection contract.

Current alarms come from the latest snapshot per source. Older alerts remain in
normalized history and are not counted repeatedly as open incidents. Check each
source timestamp before treating an absent alarm as a fresh successful probe.
Channel anyT runtime presence and named inventory do not establish per-profile
traffic accounting: the isolated process does not currently emit the required
per-user byte evidence. Do not assign unclassified or LAN traffic to anyT users
without authenticated source evidence.

The `flow_sessions` read model includes the safe DNS/SNI and egress evidence
fields needed by the Flow Explorer inline detail panel. Missing source evidence
is rendered as `not observed`; when a flow has nearby same-client DNS evidence
or a prepared DNS link, the UI may show the linked domain as `DNS-linked` rather
than promoting pseudo buckets such as encrypted ingress to primary site names.

GUI request paths should read prepared tables and small snapshot payloads only.
Health, Live, mobile pages and JSON APIs use snapshot metadata for cache
versioning and the prepared `health_mobile` / `health_shell` / `mobile_home` /
`live_mobile` summaries for status cards, capped alarms, Deploy Gate, leak
evidence, freshness and the mobile first screen. They must not parse the full
latest traffic report or rebuild the desktop Health model just to render the
shell, freshness strip, navigation chrome or `/m` root cards.

Traffic windows are prepared after each full collector pass. Source timestamps stay in
UTC in traffic buckets, while `today`, `week` and `month` are keyed by Moscow
local time. Source observations may retain their explicit time-zone offset.
Freshness selects the newest source by parsed timestamp, including UTC offsets;
lexical wall-clock ordering must not make an older offset-formatted source hide
a newer UTC observation.
The mobile home client ranking reads the same prepared `clients/today/all`
payload as the desktop inventory window. Retained inventory counters never supply
its traffic amounts. Mobile home flows, DNS and live events are limited to the
current Moscow day; recent flows are ordered by observation time. Accounting-only
rows are excluded from that flow preview. Missing prepared client data produces
an empty ranking until collection rebuilds it.
Expression indexes cover the same timestamp fallbacks used by the mobile home
flow and DNS filters. These daily previews must use indexed range searches instead
of scanning retained history during every summary rebuild.
The bounded source reads for flow, DNS and device read models also have timestamp
indexes. SQLite scans these ascending indexes backwards to satisfy both
`collected_at desc, rowid desc` terms and stop at the configured row limit.
Do not replace them with a snapshot-leading or device-label-leading index: that
would require sorting retained history on every light/live collector pass.
Fact replacement also has an expression index on its stable fact ID. Each snapshot
normalizes in one SQLite transaction, so retries replace rows consistently and a
failed import restores the prior snapshot rows instead of leaving a partial reset.
Clients and its API also give prepared traffic amounts precedence over fallback
lane aggregates. Inventory identity enrichment cannot replace that selected-window
amount with a larger alternative. Aggregate verification includes stable observed
client keys without requiring an operator-assigned registry name.
Budget uses the same prepared window totals as Dashboard and the same client list
as Clients, including period and traffic-class filters in its JSON API. Its shell
reads small prepared health data instead of loading all raw latest snapshots.
The Reports example sanitizes only its displayed sample fields; full safe exports
come from the prepared report API, so rendering the example does not repeatedly
sanitize hidden health/alert evidence.
Safe JSON/Markdown exports read `reports_llm_safe` for the selected window/class
and cap traffic/client rows before decoration and sanitization. Export anchors
do not prefetch an API response. The visible redaction example applies the same
sanitizer as the export. Existing v1 sections remain present; detailed raw catalog
and route models are not reconstructed by the export request.
Live model construction shares one snapshot-version scope across its nested
selectors. Calendar helpers reuse their fixed Moscow formatters rather than
constructing a formatter per source row or aggregate bucket.
The notification-settings read API reads its small settings table directly.
Deployment explicitly includes the tracked Reports page and API source trees
before excluding private diagnostic `reports/` directories. Rsync's exclude-only
`.gitignore` merge does not implement Git negations. Before building, deployment
compares both route source checksums against the control checkout; a build-commit
label alone is insufficient evidence that those sources were delivered.
The Apps workbench explicitly flags destination evidence exceeding the measured
client window. It preserves measured samples and their amounts, since overlapping
samples or differing observation intervals cannot be repaired by silently scaling
application bytes to the device counter.
Dashboard, Clients, DNS and safe report APIs should use
`traffic_window_snapshots` plus the aggregate tables for all three windows. The
prepared Dashboard, Clients and `reports_llm_safe` windows are class-aware and
must exist for `all`, `client`, `personal_cloud`, `service_background` and
`unclassified`; `all` must include any client visible in a narrower class.
Week/month must not scan `normalized_flows`, `normalized_dns`, `events` or raw
snapshot payloads on the request path. If a prepared historical window is
missing, render a bounded empty/fallback state until collection rebuilds it. The
diagnostic rollback switch is `GHOSTROUTE_CONSOLE_USE_PREPARED_WINDOWS=0`; it is
not the production data path for large databases.

After the first backfill the writer checks the current Moscow day for v3
traffic corrections. DNS normally keeps its six-hour range. An extended
counter or expired fine layer can change the [rebuild range](data-pyramid.md#collector-contract).
The collector updates changed five-minute buckets, rolls them into hourly and daily
aggregates, and then rewrites the small prepared
`today`/`week`/`month` payloads. Historical week/month views therefore come from
the aggregate pyramid, not from a fresh raw scan on every deploy or restart. If
an older day needs correction, run an explicit backfill/repair job rather than
making startup collection rescan old raw rows.
Use `ghostroute-console repair-aggregates --from <YYYY-MM-DD> --to <YYYY-MM-DD>`
for that repair path; date-only arguments are Moscow-day boundaries and `--to`
is exclusive. Run `--dry-run` first on live data. If the retained source rows are
already gone, the command records `missing_source` in `aggregate_state` and does
not delete existing historical aggregate chunks.
ISO intervals include the complete five-minute buckets touched by the request.
For a full repair, examine `--full --dry-run` and its coverage plan. Both preview
and apply return a nonzero exit code for a rejected full rebuild. Keep the
existing history and investigate the gaps. A collector error after the SQLite
commit can leave the JSON fallback older than the database. Check timestamps
before treating that file as current.
The detailed data-pyramid contract is documented in
[data-pyramid.md](data-pyramid.md).

## Post-Deploy Collector Guard

For routine aging, use the [maintenance and retention policy](../../../docs/maintenance-and-retention.md).
The history reset below is an explicit maintenance action, not the routine
retention mechanism.

### Explicit traffic-history reset

With operator authorization, stop only the Console service and run
`python3 modules/ghostroute-console/bin/reset-traffic-history /opt/ghostroute-console/data/ghostroute.db --execute`
from the deployed checkout. The helper checks for a busy database, builds the same
schema in a temporary SQLite file, preserves non-traffic tables and health/catalog
snapshots, checks integrity, and atomically replaces the old database. Settings,
audit, catalog reviews, notification settings and external attribution/operator
state remain intact. Unknown non-traffic tables are preserved.

Keep a private rollback copy before replacement. Remove only traffic, DNS
and live JSON snapshots from the active snapshot directory while stopped.
Otherwise the fallback reader can republish old data. Keep the approved
rollback archives, reviewed decisions, settings and alarm identities. The
budget retains its settings but loses previous usage. Its forecast needs
new observations.

**Restarting measurement at a specific instant.** Resetting SQLite alone
allows the next report to reimport earlier observations. To start fresh,
use the same UTC cutoff for reports and all three collectors.

1. Before stopping Console, use the existing restricted report identity
   with its configured router environment. Run
   `python3 modules/ghostroute-console/bin/capture-traffic-origin <private-stage>`
   with a new directory under a private parent. This samples interface, LAN
   and mobile counters through existing approved commands. It leaves the
   routing rules, kernel counters and client identities in place. A mobile
   baseline with no connected clients can be empty. The first reading of
   a new client establishes its baseline. Only later increments count.
2. While stopped, place the reviewed directory at
   `/opt/ghostroute-console/traffic-origin` outside the report checkout.
   Keep the directory owned by root with mode `0750` and the files `0640`,
   readable by the report group. Keep only the matching `cutoff.txt` under
   `data/traffic-origin/` for the application. Check the two files are
   identical and readable by their respective processes. Preserve these
   directories across releases and pair them with the matching database.
3. Run the reset and remove the fallback files described above. Restart
   Console and verify all three jobs, API health and strict bucket checks.
   Check source timestamps, including the first complete interval after the
   cutoff. An empty initial window is expected until a new sample arrives.
   DNS and router summaries that span the cutoff are excluded. The profile
   settings and the operator's policy decisions must match their saved state.
4. If the operation fails, restore the matching image, database, snapshot
   files and both origin directories as a unit before resuming collection.
   An older collector that ignores the cutoff can reimport history. Do not
   delete a baseline to clear a validation error. Keep cold backups outside
   the live snapshot directory. Delete them only with explicit approval.

Router storage cleanup is separate. Follow the [storage recovery procedure](../../recovery-verification/docs/usb-replacement.md#active-filesystem-errors)
when the volume reports filesystem errors. Never open the retired disk LAN
history to prepare a new baseline.

Offline verification:
`python3 modules/ghostroute-console/tests/test-reset-traffic-history.py`.

## Console UI release and Git rollback

Use the module playbooks for a Console release. Leave the router, shared
listeners, channel profiles and traffic history in place. This procedure is for
presentation changes compatible with the current database and API contracts.

1. Before merging, retain the previous reviewed revision in Git. Record the
   release commit and the base tag or commit. Compare the running build with
   the intended base before treating it as the previous production version.
2. Run the [local browser gate](#browser-and-dependency-upgrade-gate) on the
   release revision. Use the trusted control checkout at that same revision for
   Ansible, with its private inventory and Vault. Export `git archive HEAD`
   into a fresh private directory and set `CONSOLE_RELEASE_ROOT` to its absolute
   path. Keep the export clean. Build output and local test data stay outside.
3. Deploy the application to an existing, running Compose installation. Use
   each tag alone. Run these commands from the repository root.

```bash
cd ansible
ansible-playbook -i inventory/stealth.yml -e @secrets/stealth.yml \
  ../modules/ghostroute-console/vps/deploy-readonly.yml --tags console_ui \
  -e "ghostroute_console_release_root=${CONSOLE_RELEASE_ROOT:?}" &&
ansible-playbook -i inventory/stealth.yml -e @secrets/stealth.yml \
  ../modules/ghostroute-console/vps/expose-caddy-readonly.yml \
  --tags console_mobile_styles -e ghostroute_console_preserve_mobile=false
```

The release guard accepts only the single `console_ui` tag. The local
source sync test runs this assertion with Ansible on localhost and checks
that combining it with another tag fails.

`console_ui` checks the exported app and shared Traffic Intelligence library
against Git HEAD. It synchronizes `modules/ghostroute-console/app/` with deletion
limited to that directory. It also copies the five shared classification,
network catalog and coverage files and the verified `traffic-intelligence/lib/accounting/`
tree into the Console build context. These copies do not
replace the separately running analyzer or the router report commands. It
keeps the existing database, collector settings, report commands, service keys
and networking in place. The playbook temporarily tags the running image
for automatic recovery if startup or smoke fails. Compose receives the new
build identity for build and startup. Only after health, UI and API checks
pass does the playbook update the commit and timestamp in the installed
`.env`. The tag skips image and cache cleanup. Keep the Git reference for
recovery after the temporary image tag is retired.

The second playbook installs the buffer proxy and shared stylesheet without
saving the old pair. It restarts only the Console buffer proxy, which reads
the stylesheet on startup. A new container alone cannot refresh that copy.

After either direction, [verify collection](#verify-the-running-release),
run the [live performance gate](#live-vps-performance-gate) and complete the
[public browser checks](#browser-and-dependency-upgrade-gate). If application
smoke fails, confirm the running build before touching public CSS. If the
second step fails, correct the partial release or roll back both parts.

### Retire Console release artifacts

For a Git-only release, confirm the baseline tag on the remote. In a separate
Git index, restore the application from that tag and check for a clean diff
against the tag. Complete the release checks before retiring old artifacts.
Deleting an old database copy permanently removes that recovery point. Git
can restore code and styles only.

With explicit authorization to remove Console backups, inventory each dated
set under `rollback/`, `rollback-app/` and `rollback-report/` and any legacy
proxy copies. Verify the running build, live configuration, mount paths and
database location. Remove only identified superseded sets. Keep current data,
configuration, client material, traffic origins and unrelated services intact.
Follow the [retention policy](../../../docs/maintenance-and-retention.md) for
anything outside the approved release cleanup.

Compare full Docker image IDs with the images referenced by **all**
containers. Remove obsolete Console commit and rollback tags by exact name.
Preserve the running image and its build tag. After the test runner exits,
remove the task's temporary workspace and unused test image. Avoid broad
Docker cleanup on a shared host. Recheck storage, the running build, collection
and public delivery.

### Return to the previous UI

Use a clean checkout and a new corrective commit. For an isolated, non-merge
UI commit, review `git show "$CONSOLE_UI_COMMIT"` and use
`git revert "$CONSOLE_UI_COMMIT"` with commit approval. If that commit also
added the UI deployment tag or the mobile preservation switch, keep those
playbook changes. For example, when
the only application changes since `$CONSOLE_BASE` are the UI release, restore
just the application from that reviewed tag or commit at the repository root.

```bash
git diff --stat "$CONSOLE_BASE" HEAD -- modules/ghostroute-console/app
git restore --source="$CONSOLE_BASE" --worktree -- modules/ghostroute-console/app
git diff --stat -- modules/ghostroute-console/app
```

Review the changes, repeat the local checks, then commit the reviewed reversal
with approval. If newer application changes exist, isolate the UI changes
before reverting. Redeploy the corrective commit using both steps above.
Check the new build identity and verify that the previous UI is visible.
Git restores tracked code and styles only. Leave SQLite, private configuration
and collector state untouched.

For an older UI that predates `console_ui`, restore the app in the current
checkout as above. Running a previous playbook could synchronize the whole
repository or save the previous proxy and CSS even with extra variables.
When the installed proxy matches the target revision and reads the shared
file, a CSS-only alternative to the second playbook is available. Run from
`ansible/` after successful application smoke checks.

```bash
ansible vps_stealth -i inventory/stealth.yml -e @secrets/stealth.yml -b \
  -m ansible.builtin.copy \
  -a 'src=../modules/ghostroute-console/app/public/mobile-components.css dest=/usr/local/bin/ghostroute-console-mobile.css owner=root group=root mode=0644 backup=false' &&
ansible vps_stealth -i inventory/stealth.yml -e @secrets/stealth.yml -b \
  -m ansible.builtin.systemd -a 'name=ghostroute-console-buffer-proxy state=restarted'
```

### Source exports and optional recovery copies

The notes below describe full Console deployments without `--tags console_ui`.
Use the full procedure for initial provisioning or updates to runtime inputs
outside the application directory.

If the control checkout contains unrelated work, prepare an empty private
directory with a complete `git archive HEAD` export and pass its absolute path
as `ghostroute_console_release_root`. Keep the control checkout at the same
commit. Release sources come from the export, while private settings and
identity verification still use the trusted control checkout. Never use a
partial export with the deleting sync. Use `--skip-tags console_cleanup` to
retain older rollback tags and leave the shared build cache untouched.
For a separate release that changes collection or normalization, an explicitly
requested `ghostroute_console_preserve_release=true` saves a consistent SQLite
copy. UI releases use Git for rollback.

#### Space for rollback copies

Reserve room for another full SQLite copy plus the deployment margin and
build workspace. Recheck free space after the release. A completed offline
copy in the private rollback directory may be stored as `ghostroute.db.zst`.
Never compress the active database in place. Stream the archived copy through
decompression and compare its SHA-256 with the original. Check SQLite
integrity and snapshot coverage on the closed copy first. Publish the
verified archive in the same private directory, flush it and check the
decompressed checksum again. Retire the duplicate only with explicit
approval. Preserve the matching source archive, environment and image tag.

Compression saves space after archiving. The next online backup still
needs the full database size plus at least 1 GiB free before copying.
Budget separately for the build and for active writes. If space is tight,
run the performance spec from the control machine using a temporary
loopback-only SSH forward.

`rollback-console.sh` restores the application and configuration, leaving
the current database in place. For a separately approved data recovery,
test the compressed archive with `zstd -t`, allow space for the full database,
and decompress into a new private staging directory. Check SQLite integrity
and snapshot coverage there before planning a switch. Never extract over
a running database or mix it with another database's WAL files.

### Release source permissions

Keep the temporary **parent** private. Extract a complete tracked source tree
into a separate child directory with normal source permissions. The export root
and all report directories need a search bit for the restricted service account.
A private export root or an archive extracted with a restrictive umask can
prevent the service from running every report after sync. Inspect the source
tree before syncing. Do not change the permissions of private data, keys or
the control checkout to get past a release check.

Existing VPS copies of the health monitor's `live-check` and
`channel-health-report` commands are maintained separately from the
Console application. During upgrades the sync keeps each installed command.
During initial provisioning it copies missing commands. Match report bodies
against the router policy before rollout and follow the
[report policy refresh](../../../docs/console-router-ssh-access.md#updating-an-already-reviewed-report)
for changes. A deployment from a newer application commit can therefore
use an older approved report on the VPS. Keep the dedicated service key in
place. The collector cannot perform control-machine checks requiring Vault.
If the stored gate reports missing control tooling, verify the same checks
from the trusted control checkout and retain the original result.

### Verify the running release

The initial health request has six retries at five-second intervals so a
slow application start can complete. Failure after that still triggers
the image rollback. Verify the running image and build metadata together
after any rollback.

After smoke tests, verify a full collection through the restricted service
account. Check that the run finished, the error count is zero and the latest
`traffic_facts` and `deploy_gate` snapshots postdate the release. Review the
gate result separately. A successful response from an existing snapshot
does not establish collector health. If collection fails, inspect source
directory traversal, the approved report version and collector errors before
changing SSH settings. Confirm fresh light and live snapshots as well.

When scheduled collection is enabled, let the startup queue finish. A
successful startup collection already satisfies the full-run requirement.
Run `npm run collector:once` only if automatic collection is off or a failed
job needs a retry after diagnosis. Check process ownership before treating a
lock as stale. With the writer idle, run the following checks.

```bash
npm run verify:post-deploy
npm run verify:aggregates
npm run verify:timezone
npm run bench:dashboard
npm run report:db-size
```

`verify:post-deploy` scans retained history. Allow time for the database
reads and confirm completion before declaring success. The check requires
no active collector locks, a completed full run without blocking errors,
and fresh required snapshots (`traffic_summary`,
`router_rollups`, `traffic_evidence`, `traffic_facts`). Review optional health
errors separately. The check also verifies [retained bucket totals](data-pyramid.md#verification-at-the-retention-boundary),
prepared windows for every traffic class and the aggregate byte split
`bytes = via_vps_bytes + direct_bytes +
unknown_bytes`. This is the guard that catches a release where `/clients` or
Dashboard would accidentally show only `client` traffic while hiding
`personal_cloud` or `service_background` clients from the `all` view.

## Live VPS Performance Gate

Local `npm run test:perf` seeds a synthetic GUI database and is the deterministic
development timing gate. To measure the deployed Console against live VPS data,
use the module playbook instead:

```bash
cd ansible
ansible-playbook -e @group_vars/all.yml -e @group_vars/vps_stealth.yml -e @secrets/stealth.yml ../modules/ghostroute-console/vps/performance-live.yml
```

The playbook runs the existing `tests/e2e/performance.spec.ts`; it does not fork
or replace the performance suite. The Console runtime container is Alpine-based
and read-only, so browser tests run in an ephemeral Microsoft Playwright sidecar
container on the VPS host network. The playbook copies the current checkout's
test directory to a temporary VPS workspace, the sidecar mounts that copy
read-only, installs the matching `@playwright/test` runner in a temporary
workspace, and connects to the local Console listener at `http://127.0.0.1:<console-local-port>`.

The live config keeps the spec's page/API budgets intact but allows a longer
global test timeout. The cold live API case explicitly clears derived caches;
page cases time the first navigation in their browser context. Traces remain in
the temporary workspace for review until cleanup or the next run.

After a successful run, record the result and check that no container
still mounts the playbook's `ghostroute_console_perf_work_dir`. Remove
only that run's verified temporary workspace. Preserve failed traces for
diagnosis. If the browser image was staged for more than one check, wait
for the last check and confirm the image is unused before removing it.

For build cleanup, inspect `docker buildx du --verbose`. Match unused
layers to the Console Dockerfile and check their parent and child layers
before pruning individual IDs. Keep both active images and their rollback
targets. Traffic Intelligence can still use a previous Console image.
Check systemd service paths too. An older release can supply the network
catalog updater even when no container mounts it.

On a small VPS, the browser and tracing process compete with Console for CPU and
memory. To measure from an external client, run the same spec on the control
machine through a loopback-only SSH forward to the live Console listener. Use a
temporary Playwright config with no local web server, one worker, the same
desktop profile and unchanged page/API budgets; no database copy or fixture seed
is involved. Record where the browser ran when comparing results. Close the
tunnel and remove temporary workspaces, credentials and unused browser images
after verification.

Traffic-driven UI surfaces use one selected traffic window at a time. The
default `today` window means the operator-local day, from Moscow midnight to the
latest collected traffic window. Dashboard, Flow Explorer and Clients do not
borrow stale historical traffic totals when the current-day window is empty.
Clients still keeps historical inventory metadata for names, roles, aliases and
last-seen state, but displayed traffic totals, route split and selected client
domains come from the selected window only.

The Channels navigation page provides Overview, Clients, Apps and History views
and has its own URL-backed period, channel, client and
search controls. Channel totals and the separately labelled 30-day history follow
the selected client; search narrows client and application tables only. Selecting
a channel or client narrows application candidates before the profile cap.
Search examines all selected profiles; each profile's destination evidence is
still bounded per time segment. The page shows runtime evidence, measured bytes per channel,
clients with last observed times, and daily channel history. Its period selector
applies to totals, client and app rows. Rolling seven- and thirty-day windows
include the current Moscow day; calendar week and month are also available.
History can cover the latest 30 days from daily totals. Under the VPS defaults,
destination evidence for the partial app-family view covers at most 14 days. The page
does not distribute encrypted profile totals among applications. A runtime OK is not proof of an
authenticated application probe. Channel counters may lack route attribution,
and unknown VPS/direct splits must not be displayed as measured zeroes. Channel
D reports completed streams and Amn remains unobserved while disabled. Historical
coverage varies and profiles without a verified private label remain symbolic.

Traffic Intelligence advisory rows are read-only suggestions. Identical visible
summaries are grouped with their record counts; distinct decisions and the raw
evidence remain separate. IP-only evidence is not sufficient to identify an app
or safely infer a blocking rule. Destination review counts and advisory-record
counts represent different things and are not expected to match.
The advisory list samples up to 200 recent records; its pending count describes
that sample, not the entire historical table.

The read-only Live API returns a `Server-Timing` header with durations for flow,
model and event preparation. Use it to distinguish cold-cache work from network
delivery before changing queries or indexes; it contains timings only.
The Live API flow list uses the same lightweight flow-session representation as
the Live page and flow-list API; detailed evidence remains in the flow workbench.
Synchronous flow, DNS, inventory and Live event list builds reuse one snapshot version within
each build and recheck it on the next request; this avoids repeated metadata
queries without extending the normal cache lifetime.
Existence checks stop after the first row instead of counting entire read-model
tables; exact pagination counts are unchanged.

The VPS schema writer adds `idx_events_live_class` and
`idx_route_decisions_live_class` on its first run after upgrade. Allow for
a one-time index build. In the seeded list test, `EXPLAIN QUERY PLAN` must
show covering range searches for today's background count on both streams.
For background and unclassified pages without a client filter, the ordered scan
reads classification fields and row IDs first, then fetches the display rows
for that page in the same read transaction. The count keeps its exact filtering.
An empty page keeps the event total from Traffic Intelligence. DNS interest
has a separate display. The indexes need no router changes or history reset.

Desktop Live includes recent service events in the initial HTML. Keep
JavaScript disabled when checking the public page. Compare the rows with
the authenticated [service API](api-contracts.md#traffic-catalog-and-live-query-boundaries).
For a long list follow **Show exact total**. Check filters, the next page
and an empty page beyond the end. Client filters, explicit service page
numbers and explicit service page sizes request exact totals. Mobile
skips the separate table. A permanent loading message is a release failure.
The seeded browser suite starts a second loopback server with the real
buffer proxy so these checks include the public HTML transformation.

The same schema check builds `idx_flow_sessions_visible_day` for Flow Explorer
and the Live preview. It records the snapshot, time, ordering and display keys
for eligible rows. Keep the eligibility predicate in Traffic Intelligence.
When changing it, update the index definition and its migration together.
Test both old and new schemas with `tests/catalog-live-queries.test.mjs`
and the Traffic Intelligence flow session tests.

При первом обновлении схемы сборщик на VPS создаёт два индекса для Live.
Первое построение может занять время. Тест списка проверяет, что SQLite
считает фоновые события за день по индексам обоих потоков. Пустая страница
сохраняет итог Traffic Intelligence. DNS-запросы отображаются отдельно.
Для фоновых и неклассифицированных событий без фильтра по клиенту модуль
сначала выбирает идентификаторы подходящих строк в порядке показа. Полные
записи он читает только для текущей страницы в той же транзакции. Общее
количество событий учитывает фильтры. Изменять роутер и сбрасывать историю
не требуется.

На компьютере последние фоновые события входят в HTML страницы Live.
Проверяйте публичную страницу с отключённым JavaScript. Сверяйте строки
с [ответом API](api-contracts.md#traffic-catalog-and-live-query-boundaries).
Для длинного списка откройте **Show exact total**. Проверьте фильтры,
следующую страницу и пустую страницу за пределами списка. Фильтр клиента,
явный номер или размер страницы фоновых событий включают точный подсчёт.
На телефоне отдельной таблицы нет. Если видна только надпись о загрузке,
проверка выпуска не пройдена.
Браузерные тесты на локальной базе запускают второй локальный сервер
с рабочим кодом прокси и проверяют преобразование HTML для публикации.

При обновлении схемы создаётся и индекс `idx_flow_sessions_visible_day`
для Flow Explorer и краткого списка Live. Он хранит ключи отбора и сортировки
видимых сеансов. Правило отбора принадлежит Traffic Intelligence. При его
изменении обновите индекс и миграцию вместе. Сверьте обе схемы в тестах
сеансов Traffic Intelligence и в `tests/catalog-live-queries.test.mjs`.

Operator client attribution is registry-first. Keep real household MAC/IP/host
aliases in gitignored `device-attribution.local.json` in the Console data
directory, with public shape documented by
`docs/device-attribution.example.json`. The collector and bounded fallback
selectors may use inventory-derived IP/MAC/hostname hints only to resolve a row
to an explicit registry client; unresolved `lan-host-*`, channel labels,
DNS-interest rows and zero-byte buckets must stay out of Top clients.
LAN/Wi-Fi identity depends on the router-side Traffic Observatory scripts as
well as the Console container. When `traffic-report` or
`lan-device-counters-snapshot` changes, deploy the router runtime first so new
snapshots carry `client_ip`, `mac`, `hostname` and `observed_label`; then
review retained data for any older snapshots grouped without that identity.

The full Console deploy syncs `device-attribution.json`,
`device-attribution.local.json`, `device-aliases.json` and the sanitized
`policy-snapshot.local.json` from the gitignored Console data directory.
It excludes SQLite databases, auth files and backups. A separately approved
recovery of polluted snapshots can use `ghostroute_console_reset_db=true` to
quarantine the old database and collect fresh windows. A UI rollout or Git
rollback keeps this option disabled.

For Traffic Accounting v2 rollouts, verify that `/api/health` lists a
`traffic_facts` latest snapshot after the first standard collector run. If
`traffic_facts` is missing while legacy `traffic` is present, check the
read-only forced-command shell whitelist before debugging the Console
normalizer: the collector fetches router/VPS facts through that constrained SSH
path.

Because detailed snapshots can be cumulative, Console derives current-window
client rows from positive deltas between same-day samples per observed source,
then aggregates those sources into the canonical registry client. Dashboard
KPI totals, the daily chart, the complete client inventory and channel totals
use the same selected client-volume model for the same window and traffic class.
Compute sums before display limits or pagination. A narrower router summary
remains diagnostic when client-volume evidence exists; it is a fallback only
when that evidence is absent. Prepared identities stay stable until an accounting
rebuild: newer inventory hints must not merge disjoint byte rows on the read path.
Individual Apps and popular-site inference use only that client's measured
destination detail. Do not reconcile one client against the global Dashboard
total, and do not add synthetic `all` lanes to class-specific rows.

## Apps without DNS evidence

Check the first request to `/apps` and `/m/apps` for a device without DNS
history. A long unrelated log must not trigger an inventory query per DNS
event. The [source lookup](../../traffic-intelligence/README.md#client-dns-fallback)
is tested with unrelated events and different profiles on the same address.
The live performance check includes the first desktop request.

Both Apps views use the prepared health summary in the page header. When
a wide DNS alias search returns no matches, the smaller panel can reuse that
absence for the same sources and database version. It first checks whether
the time window now includes new events. Verify that a new DNS record appears
after ingestion. Traffic table cells use ordinary links to the selected flow,
so opening the page does not hydrate a separate navigation control per cell.
Check the page size, selected row and inline detail after following a link.

Для устройства без данных DNS проверьте первое открытие `/apps` и `/m/apps`.
Длинный журнал других устройств не должен вызывать поиск в инвентаре
на каждый запрос. В тестах есть посторонние записи и разные профили на
одном адресе. Проверка производительности включает первое открытие страницы.

В обеих версиях Apps заголовок использует готовую сводку состояния. Если
поиск по всем именам устройства в длинном списке не дал результатов, короткий
список может использовать этот результат при тех же источниках и версии базы.
Сначала проверяется, не вошли ли в окно новые события. Проверьте появление
записи после импорта. В таблице трафика ячейки ведут к потоку по обычным
ссылкам. При открытии страницы браузеру не нужно подключать отдельный
скрипт навигации к каждой ячейке. После перехода проверьте размер страницы,
выбранную строку и панель подробностей.

## Traffic Intelligence card

In Release Quality on desktop and mobile, check **Named traffic** against
the 24-hour row in the published report. The poll count shows how much
of the window was observed. Expand **Coverage and history** for 7, 14, 30
and 90 days. The recent polls have their own time span. A delayed or stale
report moves the 24-hour chart into history with its timestamp. Failed reads
hide the daily chart. A missing partition hides only the affected chart.
Console uses the
Traffic Intelligence reader and does not query raw flows for this view.

В разделе качества релиза на компьютере и телефоне сравните **Трафик с
доменом** со строкой за 24 часа в опубликованном отчёте. Число опросов
показывает полноту наблюдения. В разделе **Покрытие и история** доступны
периоды 7, 14, 30 и 90 дней. Последние опросы относятся к отдельному окну.
При задержке обновления суточная диаграмма остаётся в истории с отметкой
времени. При ошибке чтения она скрыта. Если для периода нет согласованной
разбивки, остаются доступные показатели. Console получает
готовые данные Traffic Intelligence без чтения исходных потоков.

On both traffic pages, **Traffic with a verified name** shows a partition
prepared by Traffic Intelligence. Check that the four byte counts add up to
named bytes (H) before rounding. **Shared infrastructure / CDN** includes
shared storage. It remains in H and adds nothing to catalog apps (A).
If H is zero or the snapshot lacks a consistent partition, only the chart
is omitted. No client inherits the network's distribution.

На обеих страницах трафика раздел **Traffic with a verified name** показывает
разбивку из Traffic Intelligence. До округления сумма четырёх групп должна
совпадать с объёмом трафика с известным именем (H). В **Shared infrastructure / CDN**
входят общие хранилища. Они остаются в H и не увеличивают объём приложений
из каталога (A). При нулевом H или неполной разбивке скрывается только график.
Доли всей сети не переносятся на клиентов.

The Traffic Intelligence card on `/traffic` and `/m/traffic` displays Zoom and
Teams bytes from `latest.json` → `intelligence.udpServices.byService` for the
network-wide observation window shown in the card. These medium-confidence UDP
estimates are independent of page filters and excluded from domain and app
coverage. Client pages omit them. Missing, invalid or unavailable estimates
hide the section. A measured zero appears as 0 B. The section uses Russian
for Russian browser locales after hydration and English by default.

На страницах `/traffic` и `/m/traffic` карточка Traffic Intelligence показывает
объёмы Zoom и Teams из `latest.json` → `intelligence.udpServices.byService`
по всей сети за указанный в карточке период. Оценки UDP со средней уверенностью
не зависят от фильтров страницы и не входят в покрытие доменов и приложений.
На страницах клиентов и при отсутствии достоверных данных раздел скрыт.
Измеренный нулевой объём отображается как 0 B. По умолчанию раздел на английском,
при русской локали браузера после загрузки страницы он переключается на русский.

[Stability checks](../../../docs/traffic-types.md#stability-checks) ·
[Проверка стабильности](../../../docs/traffic-types.md#проверка-стабильности)

The desktop and mobile traffic views read the private aggregate in
`traffic-types/latest.json` under the Console data directory. This card
covers all LAN clients across the latest nine available polls of the day,
independent of page filters. The analyzer publishes a separate failure
marker when it cannot process new input. A warning after ten minutes
without observations is distinct from a stale report after 45 minutes.
Check both timestamps, the analyzer and the full collection cycle.
The card never changes the accounting database or promotes a hypothesis
to a destination name. Restore either service independently.

В карточке **Traffic Intelligence** на `/traffic` и `/m/traffic` показана
последняя сводка всей LAN. Фильтры и период страницы на неё не влияют.
Проверьте время последнего замера и обновления сводки. После десяти минут
без новых замеров появляется предупреждение. При возрасте снимка или
замера свыше 45 минут проверьте полный цикл сбора Console и анализатор
на VPS. Вероятное P2P-видео учитывается как гипотеза. Оно не повышает
процент подтверждённых имён. Данные прежнего учёта сохраняются.

## Investigating different traffic totals

1. Match the Moscow period, traffic class, device and filters. Check the
   latest detailed snapshot separately from the summary. Flow Explorer and
   Live show today even if Dashboard shows a week or month. Detail retention
   can be shorter than counter history.
2. Compare the full Clients sum with the corresponding Dashboard volume.
   Check `Total = Via VPS + Direct + Unknown` for each measured scope.
   `Unknown` in the route split means missing route evidence. A flow can
   have a known destination and an unknown route, or the reverse.
3. Read the flow-detail total for the selected slice before comparing Top
   destinations and Top app families. If the share is missing, check that
   the latest full collector pass published a window with positive
   `detailCoverage.detailBytes`. Unnamed IP traffic contributes to this
   denominator. Short flows may escape sampling, and a shared address can
   serve several names. DNS counts and connection events without measured
   bytes cannot explain a counter gap.
4. For a missing name, inspect the fact's DNS status, source timestamp and
   sample identity. An exact link can survive a repeated observation of
   [the same sample](data-pyramid.md#dns-on-repeated-samples). A shared or
   IP-only destination can remain unclassified.
5. On Apps, clear evidence filters to compare Named apps and Unassigned
   against the selected device. Totals span all family pages. With route,
   channel, confidence or class selected, compare only matching detail.
   The **Include service DNS** toggle affects only the query list.

If detail exceeds the comparable counter, check overlapping intervals,
snapshot times, measurement sources and device identity before interpreting
the warning. Keep original values and the discrepancy. Never distribute the
difference by DNS popularity or add flow detail to counters. Use
`traffic-facts --json` and the prepared SQLite windows for this comparison.

For selected-client details, Console derives an activity series from sequential
current-window device snapshots. Multiple snapshots become hourly deltas; if a
client only appears in one current snapshot, the chart shows that hour as a
snapshot total rather than pretending to know the earlier peak time.

## Browser Loading Diagnostics

When Console stalls at home, keep the first failure and move the checks to
the VPS. Skip the home attempt if the operator has already reported it or
asked to exclude that path.

1. From the VPS or another network, repeat the same browser navigation at
   the public HTTPS address. Keep the hostname, certificate verification,
   browser profile and normal compression. Check the rendered content.
2. Separately run the [live performance gate](#live-vps-performance-gate)
   on the VPS. A local response alone cannot verify public delivery.
3. If both pass, stop home retries. Record the paths tested, the failed step
   and which checks passed. Leave home connectivity unresolved. Filtering
   by an access provider is possible, as are other transport problems.
   Resume home checks only on new evidence or an operator request.
4. If the public check also fails, investigate delivery. If the local check
   fails, investigate the application and host load. Keep the original test
   thresholds. A home timeout alone does not justify routing or VPN changes.

If `/health` or another Console page appears blank or takes much longer than the
usual first render, do not tune nginx, Caddy, Next.js or router runtime blindly.
First collect browser evidence, then compare it with the server-side baseline.
If the page is currently fast, leave runtime unchanged and treat the existing
`nginx -> buffer proxy -> Next.js` path as healthy. The buffer proxy requests
upstream HTML over HTTP/1.1 with `Connection: close` so Next.js streaming
responses have a deterministic end before nginx forwards them to browsers.
The root dashboard should render from prepared dashboard summaries. If optional
prepared ranking fields are absent, it must show empty/fallback UI instead of
rescanning raw site evidence during the request.

Browser evidence:

- Chrome: open DevTools, use the Network panel, enable Preserve log and Disable
  cache, hard reload the page, then inspect the `Document`, `?_rsc`, JS chunks,
  CSS and API rows. Save a HAR/export if available; otherwise keep a waterfall
  screenshot and the names of stalled requests.
- Safari on macOS or iOS: use Web Inspector Network, reload the same page and
  compare whether the stalled resource is the HTML document, an RSC request, a
  static chunk or an API call. For iPhone, use Safari remote Web Inspector from
  the Mac before changing server config.

Classify the failure before changing anything:

- slow TTFB on the HTML document means a Console server/render/SQLite/snapshot
  issue is more likely.
- fast TTFB with slow download or a mid-body stall points to proxy, TLS,
  transport, MTU or client-path behavior.
- JS or CSS chunk failures point to static asset, auth, proxy or browser cache
  handling.
- hanging `?_rsc` requests point to Next.js App Router navigation/RSC behavior.
- fast API responses with stuck HTML point to HTML streaming, proxy buffering or
  client transport, not to the collector itself.
- if regular Chrome fails but Incognito prompts for Basic Auth and opens, check
  nginx error logs for `password mismatch`. Chrome can keep stale Basic Auth
  credentials in the profile; clear the origin's site data or bump
  `ghostroute_console_basic_auth_realm` during the expose playbook to force a
  fresh prompt.
- if server-local requests are fast but browser-sized public HTML stalls after
  the first response segment, capture the public listener with `tcpdump` before
  changing the app. Repeated retransmits of the same server-to-client segment
  indicate a client-path MTU/MSS/transport issue. The public listener keeps
  gzip off and lets the buffer proxy return Brotli to browsers so Chrome-sized
  pages stay below the observed stall threshold where possible. The buffer proxy
  strips Next.js hydration scripts from public HTML so the read-only Console
  can render as server HTML plus CSS on constrained home/mobile links. For `/m`
  routes it also inlines the critical mobile CSS and removes the render-blocking
  Next stylesheet link, so iOS Safari can paint the mobile shell even when a
  static asset request stalls behind the shared HTTPS alias. If script delivery
  is explicitly re-enabled, the buffer proxy wraps
  `/_next/static/*.js` chunks in a small synchronous bootstrap and serves the
  chunk body through smaller same-origin part requests. These are transport
  workarounds only; they do not change Console data collection or routing
  state. Desktop and mobile-prefix routes should both pass through this buffer
  proxy; a direct `/m/*` route to Next.js can reintroduce mobile-only stalls.
  The same buffered read-only Console is also available on the standard HTTPS
  host without the dedicated port so constrained networks can avoid the
  non-standard listener path while Reality traffic remains separated by SNI.
  That Caddy alias forces `/_next/static/*` upstream requests to gzip so CSS and
  chunk responses have a small deterministic body instead of a long identity
  stream on mobile networks.

Server-side baseline:

```bash
# From the VPS:
curl -o /dev/null -sS -w 'ttfb=%{time_starttransfer} total=%{time_total} size=%{size_download}\n' \
  http://127.0.0.1:<console-local-port>/health

curl -o /dev/null -sS -w 'ttfb=%{time_starttransfer} total=%{time_total} size=%{size_download}\n' \
  https://<console-host>:<console-port>/health

# From the operator workstation, with Basic Auth configured locally:
curl -o /dev/null -sS -w 'ttfb=%{time_starttransfer} total=%{time_total} size=%{size_download}\n' \
  -u '<console-user>:<console-password>' \
  https://<console-host>:<console-port>/api/health

curl -o /dev/null -sS -H 'Accept-Encoding: br' \
  -w 'ttfb=%{time_starttransfer} total=%{time_total} size=%{size_download}\n' \
  -u '<console-user>:<console-password>' \
  https://<console-host>:<console-port>/clients
```

Use the browser waterfall and these timings together: server-local fast plus
operator-browser slow means the next change belongs in the Console public
listener/proxy/client path, not in Channel A/B/C, managed DNS, sing-box or
router firewall.

## Browser And Dependency Upgrade Gate

Treat browser delivery as a release contract whenever changing Next.js, React,
Playwright, CSS/build output, middleware, nginx, Caddy or the Console buffer
proxy. A dependency bump that passes TypeScript but changes streaming, static
assets, hydration, compression or redirects can still break Safari/iOS.

Before deploy, run the [local acceptance sequence](testing.md#local-entry-points)
from `modules/ghostroute-console/app`. The combined command runs `test:data`
before `test:gui`. A failure in the first stage can be reproduced without
starting a browser. Resolve the first failed assertion and run the affected
downstream checks on the same revision.

```bash
export GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test
npm run test:gui:all
python3 -B ../tests/test-mobile-styles.py
```

If only the HTML or JSON disagrees with a verified model, compare the
request parameters, API field selection and server-rendered output before
investigating CSS. See [Locating a regression](testing.md#locating-a-regression).

Check that changing the Dashboard period retains the selected traffic
class. Inspect filtered Flow Explorer rows, inline details, pagination and
reset. On mobile, check the single search field, channel filters, History
and navigation through More. Use synthetic data for these checks.

After deploy, confirm the running image exposes the expected
`GHOSTROUTE_CONSOLE_BUILD_COMMIT`, then run the live performance gate:

```bash
cd ansible
ansible-playbook -e @group_vars/all.yml -e @group_vars/vps_stealth.yml -e @secrets/stealth.yml ../modules/ghostroute-console/vps/performance-live.yml
```

The live performance playbook removes its temporary Playwright Docker image from
the VPS host after a successful run. Keep that default enabled for normal
operations; use `-e ghostroute_console_perf_cleanup_image=false` only for
short-term image-cache debugging.

Finish with a real public-browser check, not just local curl:

- WebKit/iPhone or real iPhone Safari opens the no-port public URL and lands on
  `/m`.
- computed styles show the graphite body background (`#101214`) and a fixed
  `.mobile-dock` grid with five links. Open More and follow Live.
- With external CSS blocked, check channel filters, traffic row alignment and
  History on `/m/channels`. Verify Health navigation without JavaScript.
- `/m` has inline critical mobile CSS and no render-blocking
  `/_next/static/css/*.css` link on the first mobile paint.
- `/m/live` renders `Client activity summary`.
- On `/m/clients` open a client and follow the Apps and Domains tabs in one
  session. The response includes one copy of the shared stylesheet. Check
  the first and subsequent compressed responses separately. Compare the
  same requests over another path before changing the shared listener.
- desktop `/traffic` keeps the selected-row inline detail panel.
- public browser-compressed requests for `/traffic`, `/m/live`,
  `/api/flows?pageSize=25` and `/m` stay inside the 20-30 second operator budget.

Plain identity `curl` can be useful for diagnosing public delivery stalls, but it
is not the browser compatibility contract. If browser-compressed public requests
and WebKit/iPhone render checks pass while server-local requests are fast, do not
change Channel A/B/C/D/M, managed DNS, sing-box, dnsmasq or router firewall to
chase a Console browser symptom.

References for this runbook:

- Chrome DevTools Network: `https://developer.chrome.com/docs/devtools/network/overview`
- Safari/WebKit Web Inspector Network: `https://webkit.org/web-inspector/network-tab/`
- nginx proxy buffering: `https://nginx.org/en/docs/http/ngx_http_proxy_module.html`
- Next.js App Router streaming: `https://nextjs.org/learn/dashboard-app/streaming`

## Runtime Secrets

Router access for this collector uses a dedicated restricted service credential,
never the operator private key. Keep the endpoint metadata and
`vault_console_router_private_key` / `vault_console_router_known_hosts` in the
encrypted local Vault. A local fallback may use only the dedicated ignored
`secrets/router-console-ssh/` key. The router forced command accepts reviewed
report requests; arbitrary commands, file uploads and forwarding are rejected.
See [staged migration and rollback](../../../docs/console-router-ssh-access.md).

VPS egress identity is configured explicitly with `GHOSTROUTE_VPS_EGRESS_IP`,
`GHOSTROUTE_VPS_EGRESS_ASN` and `GHOSTROUTE_VPS_EGRESS_COUNTRY`. Console does
not infer egress IP/ASN/country from the public Console URL.

## Interface Notes

Traffic confidence preserves `observed` from the machine source. It describes
the observation and does not assert complete collection, known identity,
destination bytes or a proven route. Client lane counters are labelled
**observations**, because a counter interval and repeated conntrack samples are
not unique connections. A counter-only client has zero observed destinations;
reconciliation must not invent one. Desktop and mobile show **not measured**
for connection events without byte counters. Their destinations and selected
outbounds are detail evidence and never allocate overlapping profile bytes.
Flow API responses preserve a small `measurement` object (`kind`,
`bytesMeasured`, `byteConfidence`, `label`) while omitting raw evidence. Clients
must treat `bytesMeasured=false` as **not measured**, even when the accounting
placeholder is zero. Fast list reads preserve this metadata for counters and
connection events as well as ordinary flow samples.
For channel-specific source limits and the shared coverage contract, see
[Traffic Observability](../../traffic-observatory/docs/traffic-observability.md#common-measurement-contract).

- `/traffic` keeps wide flow tables horizontally scrollable and treats
  category-only rows as aggregates in the route explanation instead of implying
  a concrete site saw the category label.
- `/traffic` labels destination evidence as `DNS`, `SNI`, `DNS-linked`, `IP`,
  `category`, `counter` or `not observed` so exact visited-site evidence stays
  separate from DNS-linked and aggregate traffic groups. Pseudo traffic buckets
  such as encrypted ingress are not shown as primary site names when DNS/SNI or
  linked DNS evidence exists.
- `/dns?page=&pageSize=` can page up to 500 rows for larger troubleshooting
  windows.
- `/catalog?page=&pageSize=` pages the read-only catalog snapshot up to 1,000
  rows per page.
- `/health` alarm ack/snooze/reopen is stored as a narrow operator state overlay
  on the VPS under `operator-state/`, selected by `GHOSTROUTE_ALARM_STATE_FILE`.
  The service key needs no router write permission for these actions.
- `/clients` keeps row selection in `?client=<device-or-client-id>` without
  filtering the table, and each row uses plain document links so the detail
  panel follows the selected device even when browser-side navigation is
  unreliable.
- `/clients` stays a lightweight inventory and selected-client traffic view.
  Heavy selected-device application and DNS evidence is intentionally kept out
  of this render path so the inventory remains fast on the live database.
- `/apps` is a read-only app-family explanation page backed by prepared
  destination bytes and DNS signal counts. It includes the same active Device
  Inventory selector, then renders selected-device app families and latest DNS
  domains. DNS popularity never becomes traffic bytes; unmapped traffic stays
  visible as unmapped/residual evidence. The nDPI column is a diagnostic
  prototype only: it shows expected/offline nDPI protocol comparison when
  samples exist and never changes routing or accounting. Mobile `/m/apps`
  follows the same selected-device default and service-DNS include toggle.
- `/traffic` keeps factual byte/session counters in the flow table, but its
  top-of-page prominence ranking can apply explicit noisy-domain presentation
  weights. This prevents chatty domains from dominating the operator view while
  leaving route/accounting evidence unchanged.
- `/live?eventsPage=&eventsPageSize=&servicePage=&servicePageSize=` renders
  client and service/background live events separately, with millisecond event
  times and page sizes up to 500 rows.
- `/api/live/stream` exposes Server-Sent Events for live DNS/flow/route/alert
  updates from append-only real log events, with polling fallback in the UI.
- `/api/actions/catalog/*` implements review, dry-run, apply preparation and
  rollback recording.
- `/api/notifications/*` stores notification settings and supports ack/snooze
  actions without storing delivery secrets.
- `/api/actions/ops` records controlled ops actions such as collect/report
  refresh and collector restart requests.
- `/api/alarms/:id/(ack|snooze|open)` updates only the VPS-backed alarm state
  overlay and keeps derived `alarm_events` as factual snapshot evidence. It
  never mutates DNS, sing-box, dnsmasq or router firewall.
- `/settings` is a readonly runtime inventory: collectors, retention, read
  models, access posture, router profile status, safety gates and notification
  readiness are shown without exposing real endpoints, ports, users, keys or
  local device identifiers.

## Mobile Surface

Mobile Safari/iPhone gets a separate ultra-light Console surface under `/m`.
Mobile requests for `/`, `/traffic`, `/dns`, `/clients`, `/channels`, `/apps`,
`/health`, `/live`, `/catalog` and `/settings` redirect to their matching
`/m` pages unless `desktop=1` is present. Home, Flows, Clients, Channels and
Health stay in the bottom bar. More opens Live, DNS, Apps, Catalog and Settings.

The `/m` pages use the same read-only snapshots and selectors, cap page size to
25 rows, omit side panels and desktop charts, and use plain document links.
`/m/health` exposes compact status cards, Alarm Center, Deploy Gate, Health
Center probes, Leak-check evidence and freshness so remote triage can happen
from an iPhone without loading the desktop workbench. It is served as a raw
no-JS HTML route, so Safari does not need to hydrate a React page or fetch
page-specific chunks before the operator can read the health state. The public
buffer proxy inlines critical mobile CSS for `/m` routes so the first paint does
not depend on the external Next stylesheet.

On `/m`, Top destinations follows Top clients. Compare its first five labels,
amounts and route breakdowns with desktop Dashboard using **Today** and **All traffic**.
Each row opens a destination search in today's Flows.

`/m/live` includes a compact Client activity summary next to the live event
stream. Each mobile page includes a `Desktop version` link back to the full
workbench with `desktop=1`. Both editions share the public HTTPS
listener.

Basic Auth still protects HTML, API and operator data routes; immutable
`/_next/static/` chunks and browser metadata probes are public cacheable assets
to avoid iOS Safari auth loops. The VPS proxy forwards the external host and
port through `X-Forwarded-*` headers; mobile redirects use those headers so they
stay on the public Console URL instead of the internal `localhost:<console-local-port>`
container upstream. On the standard HTTPS alias, `/_next/static/*` is fetched
from the local nginx listener with upstream gzip enabled to avoid Safari
rendering raw HTML while waiting for an uncompressed stylesheet to finish.

## Release Hardening

- PR/functional smoke uses the seeded GUI database across desktop and mobile
  Playwright projects; performance remains a separate release gate.
- Data-layer releases also run timezone, aggregate consistency, dashboard
  benchmark and DB-size checks against the seeded GUI database:
  `npm run verify:timezone`,
  `GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test npm run verify:aggregates`,
  `GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test npm run bench:dashboard` and
  `GHOSTROUTE_CONSOLE_DATA_DIR=../data/gui-test npm run report:db-size`.
- Collectors validate incoming JSON snapshots against tolerant versioned
  contracts. Unknown fields are preserved, but missing core fields are recorded
  as collector errors instead of being inserted as broken snapshots.
- Read-only derived selectors use a short in-process cache keyed by lightweight
  snapshot metadata, filters and pagination. The default TTL is 300 seconds. The
  cache covers the heavy sidebar pages; browser-side prefetch is intentionally
  avoided for those pages.
- Desktop Snapshot details and `/api/health` expose both build commit and UTC build
  timestamp so operators can confirm which deployed container is serving the UI.
- The VPS read-only deploy builds the new Console image before replacing the
  running container, tags the prepared image with the build commit, passes the
  build timestamp into the app, and attempts rollback to the previous image if
  local health/UI/API smoke fails.
- UI-only updates skip Docker image and cache cleanup. For full releases,
  after successful smoke, normal cleanup keeps the active image, drops
  inactive commit and rollback tags, and prunes unused Docker build cache.
  The Git reference remains available after cleanup.
