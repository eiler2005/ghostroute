# Maintenance, safe cleanup and traffic retention

This guide covers storage owned by GhostRoute and Console. Use the module owner
and a concrete path before deleting data. Maintenance of Console storage does
not require changes to router routing, DNS, channels or issued client profiles.

## Console traffic policy

Compose sets `GHOSTROUTE_TRAFFIC_RETENTION_DAYS=14`. The full collector
prunes expired records on every pass. Light and live polls clean only their
own sources. If collection stops, global cleanup resumes with the next
full run. File rotation, payload expiry and row limits stay active throughout
the day. The full writer checks aggregate limits again after rebuilding the
windows because a new rollup can recreate an expired calendar bucket.

The same writer starts physical maintenance only from 04:15 inclusive to
05:30 exclusive Moscow time. Once per local date it attempts a truncating
WAL checkpoint under the existing lock. It temporarily sets the busy timeout
to 100 ms. That limits waiting for locks, not the total work. A busy reader
leaves the page budget and success marker untouched. After a successful
checkpoint the writer commits incremental page reclamation where supported
and the [success marker](../modules/ghostroute-console/docs/database-schema.md#versioning)
`traffic_maintenance.completed_at` together. This commit can start a new WAL.
After a failure, a later full pass in the window can retry. A missed window
waits until the next night. Check the last successful date and collector logs
before investigating long reads or missed polls. No extra cron job is needed.

For snapshot cleanup, SQLite searches the capture-time indexes of flows,
facts, clients and DNS links. A temporary primary key collects each expired
snapshot ID once, even if several sources report it. The newest snapshot
and timestamps exactly at the cutoff are excluded from this selection.
The retention test checks the four query plans and the surviving rows.

The writer builds UTC indexes for DNS, destinations and lane detail on its
first schema check. Allow disk space and time for this one-time step. A full
pass reads the catalog and snapshot version once. It verifies both stored
five-minute projections before reusing a bucket and hashes only rewritten
buckets again. For rollback, restore the previous collector image and its
schedule. The earlier writer can use the same schema and maintenance marker.
Keep the indexes and data in place.

| Data | Maximum age in the deployed profile |
|---|---|
| Superseded traffic evidence and facts files in the compact profile | 2 hours when SQLite records the file and a newer file for that source exists. Current files stay available for fallback. |
| Live snapshots, other superseded JSON files and heavy SQLite payloads | 6 hours. The full collector keeps the latest traffic sample for up to 24 hours. |
| Small counter summaries, service and unclassified detail | 24 hours |
| Normalized traffic, DNS, event detail and traffic snapshot metadata | 2 days |
| Fine traffic and DNS buckets | 3 days for traffic and 1 day for DNS |
| Hourly and coarse traffic, destinations, DNS and lane detail | 14 days by bucket start or last observation |
| Daily client totals and matching all-lane projection for monthly budgeting | 31 days, with destination detail removed after 14 days |

The collector applies the [traffic limits](../modules/ghostroute-console/app/scripts/lib/traffic-retention.mjs)
and [operational cleanup](../modules/ghostroute-console/app/scripts/lib/normalize.mjs)
even when older per-table settings request longer history. Standalone
collectors with the variable unset retain their previous limits with a
90-day ceiling. Daily client totals can cover a longer period than the
hourly Budget chart and destination rankings. See the [window rules](../modules/ghostroute-console/docs/data-pyramid.md#window-planning).
A change to a longer period cannot recover deleted data.
Credentials, operator settings, client imports, attribution rules, audit
records, catalog reviews and manual deployment backups are separate.

When a compact collector creates an empty database, it enables incremental
vacuum before initializing WAL. Each scheduled pass can reclaim up to 4,096
free pages. Check `PRAGMA auto_vacuum` on an existing file or one initialized
first by the web server. Mode `0` reuses freed pages inside the file. Mode
`2` supports incremental vacuum. Collector connections request a 64 MiB
retained journal limit. Active readers can keep
the WAL larger. Track database, WAL and snapshot sizes independently with
`npm run report:db-size` and filesystem usage checks. The time windows
bound history, while event volume determines actual disk use.

Deleting rows makes SQLite pages reusable. It does not necessarily reduce the
database file immediately. Do not delete a live `-wal` or `-shm` file to reclaim
space. Inspect file size and free pages first. Physical compaction requires a
separate maintenance window and adequate temporary disk space. Normally preserve
a consistent backup first; if the operator explicitly declines same-disk copies,
document that deleted archive history cannot be recovered. Stop only Console,
prune expired raw files first to make room, apply retention with the reviewed
schema, run `pragma wal_checkpoint(truncate)` and `VACUUM`, then run
`pragma integrity_check` and restart Console even if maintenance fails.
Compare aggregate totals before/after; do not rebuild or reset aggregate history
as part of physical compaction. There is no scheduled heavyweight `VACUUM` on page requests or collector
cycles.

## What can be cleaned

For the router, keep the active isolated-channel SQLite database, JSONL
export and channel log cursors together. The sampler expires intervals and
gaps after eight days. An unchanged export timestamp alone is normal during
quiet polls. Before retiring a stopped USB observer, preserve its final RAM
report and matching device checkpoint privately. The next run replaces the
same checkpoint. See [USB checks and rollback](../modules/traffic-observatory/docs/usb-polling.md).

На роутере сохраняйте вместе рабочую SQLite, выгрузку JSONL и позиции
чтения. Сборщик удаляет интервалы и разрывы старше восьми дней. Если новых
событий нет, время выгрузки может оставаться прежним. Перед удалением данных
остановленного измерителя сохраните отчёт из RAM и соответствующую сводку
с USB в закрытой папке. Следующий замер заменит сводку.
[Проверка и откат](../modules/traffic-observatory/docs/usb-polling-ru.md).

| Area | Safe scope | Preserve / prerequisites |
|---|---|---|
| Docker test images and build cache | Remove the task's unused browser image, dangling images (`docker image prune -f`) and unused build cache (`docker builder prune -f`). | Inspect `docker system df` and image ownership. Keep the running Console image and the reviewed rollback tag. |
| Temporary Console test workspaces | Completed task-owned directories such as `/tmp/console-public-browser`, `/tmp/console-channel-profiler`, `/tmp/ghostroute-console-perf-vps`. | Stop/finish their test processes first; retain useful failure results privately before removing them. Remove temporary test credentials. |
| Console raw JSON | Expired files in `/opt/ghostroute-console/data/snapshots/`. | Prefer collector retention. Coordinate manual deletion with Console and keep current health/policy evidence. Never clear all of `data/` as a shortcut. |
| Console traffic database/history | The explicit history-reset helper, after operator authorization and stopping only Console. | Preserve operator state and the schema. Always restart Console and check API/channel observations. See the reset procedure below. |
| Old traffic database copies | Explicitly identified obsolete `.db` backups/quarantines belonging to Console. | Decide whether historical recovery is still needed. Keep a clean data baseline plus image/source/configuration when code rollback is required. |
| Deployment rollback directories | Obsolete releases after reviewing their contents and confirming a working replacement. | Do not remove the currently reviewed rollback set, service credentials, attribution files or encrypted recovery bundles. |
| Local `reports/` and generated artifacts | Task-owned disposable diagnostics after retaining needed evidence privately. | Generated QR/URI/profile bundles and approved identity manifests are credential material, not cache. Preserve them and verified encrypted backups. |

Do not use `docker system prune --volumes` or indiscriminate volume/container
deletion as routine cleanup. Other applications can own persistent databases and
stopped recovery containers on the same VPS. Tagged application images also need
an ownership/recovery decision before removal.

Never clean router/VPS channel configuration, keys, certificates, persistent
firewall hooks, recovery cron entries or client bundles to solve Console disk
pressure. Channel anyT's issued identities and automatic recovery are protected
production assets. Router traffic evidence remains read-only relative to routing.

## Traffic reset and backup lifecycle

Routine aging is automatic and preserves the traffic baseline.
The VPS collector writes compact JSON and rolls files during normal collection.
SQLite reuses freed pages inside the database. Check page size, page count,
free pages and WAL size separately from the external archive. On an existing
database with auto-vacuum off, pruning alone may leave the file size unchanged.
Avoid a full database rewrite during a low-space alert.

В компактном режиме сборщик VPS хранит заменённые JSON-файлы фактов и
свидетельств трафика два часа, если старый путь зарегистрирован в SQLite
и доступен более новый файл того же источника. Для остальных файлов действует
обычный шестичасовой срок. Содержимое тяжёлых снимков в SQLite хранится
шесть часов. Последний снимок трафика при сбое источника сохраняется до суток.
Сроки для деталей, сводок и месячного бюджета остаются прежними.
При каждом полном проходе сборщик удаляет просроченные данные и повторно
проверяет агрегаты после пересчёта календарных периодов. Подробные данные
хранятся до двух суток, пятиминутные сводки трафика до трёх суток, а DNS
до суток. Часовые и более крупные сводки хранятся до 14 суток. Суточные
итоги для бюджета остаются до 31 суток без детализации после 14 суток.

Время начала физического обслуживания ограничено окном с 04:15 включительно
до 05:30 по Москве. Сборщик под той же блокировкой выполняет контрольную
точку WAL с усечением. Временный предел ожидания блокировок в 100 мс
не ограничивает продолжительность всей операции. Если чтение мешает усечению,
сборщик оставляет прежнюю отметку и повторяет попытку в следующем полном
проходе в пределах окна. После успешной контрольной точки сборщик за одну
транзакцию освобождает до 4096 страниц в режиме `auto_vacuum=2` и записывает
`traffic_maintenance.completed_at`. Эта транзакция может открыть новый WAL.
Успешное обслуживание выполняется раз за московские сутки. При ошибке
возможна повторная попытка в том же окне. При пропуске окна сборщик ждёт
следующей ночи. Проверьте дату последнего успеха и журнал сборщика, затем
проверьте длительные чтения и пропуски опросов. Отдельная задача cron не нужна.

При очистке снимков SQLite ищет старые строки по индексам времени сбора
в таблицах потоков, фактов, клиентов и связей DNS. Временная таблица хранит
каждый найденный номер снимка один раз, даже если его вернули несколько
источников. Последний снимок и строки ровно на границе срока хранения
исключаются из отбора. Тест проверяет планы четырёх запросов и сохранность строк.

При первой проверке схемы сборщик создаёт индексы UTC для DNS, назначений
и детализации трафика. Учтите время и место для этой операции. За полный
проход сборщик один раз читает каталог и версию снимков. Перед повторным
использованием пятиминутного интервала он сверяет обе сохранённые проекции.
Повторная проверка нужна только для перезаписанных интервалов. Для отката
верните предыдущий образ сборщика и его расписание. Сохраните базу, индексы
и совместимую отметку об обслуживании.

SQLite может повторно использовать освободившиеся страницы внутри файла.
При нехватке места проверяйте архив, WAL и свободные страницы отдельно.
Для полной перезаписи базы нужен запас места и отдельное окно обслуживания.
For an explicitly requested full history reset, use the
[Console runbook](../modules/ghostroute-console/docs/operator-runbook.md#explicit-traffic-history-reset)
and [`reset-traffic-history`](../modules/ghostroute-console/bin/reset-traffic-history).
The helper replaces the database atomically using the same schema, preserving
non-traffic operator state. Remove approved old traffic snapshots/backups in the
same stopped window so they cannot remain as hidden copies.

Router counters are not reset. A fresh collection may again display cumulative
current-day values; that does not mean the deleted Console history was restored.

Automatic full-database backups are disabled by default. When deliberately
enabled, the deployed policy normally keeps at most one backup for one day and
enforces size/free-space guards. Deployment rollback directories are independent
of that automatic backup retention: review them after successful releases and
retain traffic-bearing manual database archives for no more than 90 days unless
the operator explicitly establishes a different private archival policy. A clean
non-traffic rollback database does not retain old traffic history.

After intentionally deleting old traffic backups, code/configuration rollback can
still work against the compatible clean database, but deleted history is no longer
recoverable from those removed copies. Never imply that an image rollback alone
restores deleted data.

## Maintenance checks

Start with `df -h`, `docker system df`, and a bounded listing of known Console
database/backup paths. The Console `report:db-size` command can inspect table
storage, but a full SQLite page inventory can be expensive on a large database;
use it during quiet periods rather than as a frequent health probe.

After cleanup or retention changes, verify:

1. The existing Console image starts and `/api/health` and `/traffic` answer.
2. D, anyT and Snell Health cards distinguish fresh runtime observations from
   missing application probes; service-key collection still works.
3. Traffic totals maintain `Total = Via VPS + Direct + Unknown` for remaining data.
4. The working image and chosen rollback assets remain present; disk free space
   is adequate for the next build and any planned database backup.
5. Shared infrastructure work still passes the authenticated anyT production gate
   with all issued imports preserved.

Private maintenance evidence belongs in ignored operator reports. Public docs
record the policy and procedure, not real endpoints, credentials or traffic rows.
