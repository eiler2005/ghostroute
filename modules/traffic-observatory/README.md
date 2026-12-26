# Traffic Observatory Module Overview

[All modules / Все модули](../README.md) · [System map](../../docs/architecture.md#system-map) · [Карта системы](../../docs/architecture.md#карта-системы)

The router records counters and bounded observations without changing
forwarding. [Evidence](bin/traffic-evidence) feeds [facts v3](bin/traffic-facts).
[Traffic Intelligence](../traffic-intelligence/README.md) consumes those
results. Use [traffic-report](bin/traffic-report) for human inspection only.

Роутер снимает показания. Объём по счётчикам и подробности соединений могут
описывать одни и те же байты. [Как VPS читает наблюдения](../../docs/traffic-publication.md#ru)
· [Что означают цифры в Console](../../docs/traffic-types.md#измерения-на-dashboard).

[Guarded DNS observation](docs/guarded-dns.md) ·
[Дополнительный сбор DNS](docs/guarded-dns.md#дополнительный-сбор-dns)

[Temporary DNS and connection name trial](docs/name-trial.md) ·
[Проверка источников имён](docs/name-trial.md#проверка-источников-имён)

LAN route-counter deltas carry explicit interval bounds and are emitted as
volume facts independently of sampled connection detail. A covered connection
sample is detail evidence and must not be added to its owning volume interval.
This preserves total usage when app/destination observation is incomplete.
Encrypted or unobserved app attribution remains unknown; DNS query volume must
not manufacture transferred app bytes. These additive fields keep the
`traffic-facts` schema-v3 interface compatible with existing consumers.
Both legacy nine-field LAN counter rows and rows extended with MAC/hostname
metadata are accepted. Optional identity metadata must not remove counter bytes.

For provider usage read `network_boundary.internet` in `traffic-summary --json today`.
For visible local IPv4 transfers read `network_boundary.local`. Their intervals
can differ. The client split, proxy and interface counters overlap. See
[Internet and local network counters](docs/traffic-observability.md#internet-and-local-network-counters).

## Purpose

Traffic Observatory provides day-to-day usage and routing reports for WAN,
LAN/Wi-Fi, Home Reality QR clients, popular destinations and split-routing
mistakes.

## Features

- Current-day and historical traffic reports.
- LAN/Wi-Fi device counters with redacted labels by default.
- Home Reality QR client accounting for remote iPhone/Mac clients.
- Routing mistake hints for managed domains and direct/VPS exits.

## How It Works

Accounting maintenance owners refresh mangle counters; read-only collector
scripts snapshot the existing byte totals without invoking those owners.
Control-machine reports pull those counters through the shared router SSH helper,
combine them with local metadata and render safe Markdown/text output for humans
and LLM handoff.

The router collects three bounded RAM windows in sequence.
`lan-flow-facts-snapshot` samples conntrack byte deltas by client, destination
and route. `dns-query-snapshot` records dnsmasq queries and answers.
`sing-box-route-evidence-snapshot` reads outbound events from available
service logs. These observers leave routing rules and service policy alone.
For volume accounting, `lan-device-counters.tsv` supplies per-client
VPN/WAN/other counter deltas. Console imports router rollups separately from
`traffic-evidence`. The `5min/hourly/daily/weekly/monthly` layers cover
only the retained LAN window and can be incomplete.

## Architecture

- `bin/` contains local reporting commands.
- `router/` contains ASUS Merlin runtime collectors.
- `lib/traffic_measurements.rb` owns common counter increments, byte partitions,
  volume-fact construction, measurement kinds and per-channel coverage. LAN,
  Home Reality and isolated-channel sources are adapters to this shared core,
  rather than separate accounting implementations.
- Shared parsing and redaction helpers live in `modules/shared/lib`.

The router keeps protocol-specific readers: conntrack and device counters for
LAN/Wi-Fi, encrypted ingress counters for Home Reality, named statistics/peer
counters for isolated engines and completed CONNECT streams for Channel D.
Their different visibility is preserved. B/C/M without independent byte evidence
remain `not_observed`; neither another channel's counters nor connection counts
can fill that gap. Inactive labs are never started for monitoring.

## Read-only / Mutating Contract

Readers observe existing counters/logs and write only their evidence state.
`cron-traffic-evidence` runs the flow, DNS and route-log readers every five minutes,
separately from the six-hour maintenance job. It never refreshes firewall rules.
The supervisor starts `TrafficEvidence` at minutes 1, 6, 11 and so on,
`MobileRealityCounters` at minutes 3, 8, 13 and so on, and enabled
`IsolatedChannelCounters` at minutes 4, 9, 14 and so on.
`MobileRealityCounters` maintains accounting rules. The counter snapshot
job saves Home Reality readings, and reports can take current readings.
Kernel byte visibility (`nf_conntrack_acct`) is provisioned by the explicit
`lan-traffic-accounting-refresh` owner, which saves the prior value. The sampler
reports `accounting_disabled` without changing it. The legacy rollback helper
changes the kernel accounting switch. Keep it out of storage recovery.

DNS and route collection track each log by inode, offset and a SHA-256 digest
of up to 64 bytes preceding the cursor.
Repeated polls skip previously read records. Rotation or truncation resets the
cursor. Incomplete lines wait for completion and bounded backlog is reported.
The DNS reader keeps source timestamps across midnight and marks fallback
timestamps as approximate. Conntrack polling is still partial:
connections completed between polls and hardware-offloaded bytes may be absent.
An unobserved destination cannot be reconstructed from client totals or DNS popularity.

Every five minutes the router updates three independent windows in RAM.
DNS and route history each hold up to 20,000 rows or 4 MiB, whichever comes
first. The first observation starts at the end of each log. The six-hour
maintenance job uses the last completed LAN sample without sampling again.
Neither the readers nor the samplers fall back to disk for these histories.
The [LAN detail window](#lan-detail-in-ram) uses separate limits on every batch.

The [five-minute VPS reader](../../docs/traffic-publication.md#two-clocks)
pulls LAN and DNS observations through fixed read-only commands. Separately,
the full Console collector can use `traffic-facts --json --with-evidence` to
derive both snapshots from one read of the source set. A successful full
pass counts toward the [default 15-minute interval](../ghostroute-console/docs/operator-runbook.md#collection-cadence).
A reboot or sustained collection outage can lose unimported detail.
Volume accounting still uses the independent counters.
The polling interval is independent of byte-counter ownership and the Console
ingestion interval. Before shortening it, measure successful (not locked or
load-skipped) sampler runs: elapsed time, child CPU time, available memory and
storage writes. Average whole-router CPU share is `cpu_seconds / (interval_seconds
* cpu_count)`; elapsed duty is `elapsed_seconds / interval_seconds`. File-size growth
is not bytes written: retained TSV histories can be rewritten even without growth.
Use repeated observations under ordinary and peak traffic; do not infer throughput
impact from load average alone or change routing to benchmark an observer.

Run collection checks with `./tests/run-traffic.sh --collection`. Console data and
GUI checks are separate gates described in [tests](../../tests/README.md#traffic-layer-gates).

## Public Commands

- `./modules/traffic-observatory/bin/traffic-report`
- `./modules/traffic-observatory/bin/traffic-report check`
- `./modules/traffic-observatory/bin/traffic-evidence --json today`
- `./modules/traffic-observatory/bin/traffic-facts --json today`
- `./modules/traffic-observatory/bin/traffic-summary --json today`
- `./modules/traffic-observatory/bin/traffic-summary --json recent --hours 2`
- `./modules/traffic-observatory/bin/traffic-rollup-export --json today`
- `./modules/traffic-observatory/bin/traffic-report today`
- `./modules/traffic-observatory/bin/traffic-report channel-c`
- `./modules/traffic-observatory/bin/traffic-report yesterday`
- `./modules/traffic-observatory/bin/traffic-report week`
- `./modules/traffic-observatory/bin/traffic-daily-report`

`traffic-facts --json` is the machine contract (`schema_version: 3`) consumed by
Console. It reads `traffic-evidence --json` by default; `traffic-report` remains
operator/debug output and a rollback source only.

`traffic-evidence --json <period>` applies explicit UTC window bounds for
`today`, `yesterday`, `week`, `month` and `YYYY-MM-DD` before facts are built, so
retained router tails do not leak old rows into current accounting. Evidence
mode includes current LAN and Home Reality counter snapshots in a temporary state
copy for live `today`/`week`/`month` windows, keeping the source router files
read-only while matching `traffic-summary` freshness.
LAN counter decreases mark a coverage gap and contribute only non-negative
observed increments, using the same reset semantics as the summary. Live
counter observations extend the latest historical interval; Console replaces
contained partial intervals with their later owning interval rather than adding
the cumulative observations together. Historical windows never append live data.
Evidence is conservative: route/ipset matches are policy intent until real egress
or outbound evidence exists. Per-client route counters prove their own total
split; they do not assign that split to sampled destinations. Ingress
connection/outbound counts prove neither per-app bytes nor route-byte proportions.
Profile counters remain volume-only facts with unknown destination and route
until matching byte evidence exists.
Joining outbound proof to a sampled flow also requires the same channel and client identity;
a shared destination and nearby timestamp alone cannot prove its route.
DNS links only use safe time-ordered answers, and unverified route bytes stay in
`unknown_bytes` to preserve the accounting invariant.

`modules/traffic-observatory/bin/live-check` remains a compatibility wrapper,
but the canonical live A/B/C health owner is
`./modules/ghostroute-health-monitor/bin/live-check`.

## Runtime Storage & Artifacts

See [experimental USB write reduction](docs/usb-polling.md) for the
isolated-channel poll transaction, quiet exports, the independent one-hour
device check and rollback. A quiet JSONL file can legitimately keep its
timestamp while the sampler continues advancing its SQLite state.

- The [LAN detail window](#lan-detail-in-ram) and the two sampled histories
  in `/tmp/ghostroute-traffic-evidence` always live in RAM. The original
  resolver and transport logs remain under their service owners.
- Counter histories, published rollups and the isolated-channel spool normally
  live under `/opt/var/log/router_configuration` on writable USB. In
  [temporary read-only recovery](../../docs/router-runtime-map.md#storage-ownership-and-operating-modes),
  `/opt/var/log` is a RAM bind mount. Its contents disappear on reboot.
- In [emergency DNS mode](../recovery-verification/docs/usb-replacement.md#emergency-dns-mode-until-usb-replacement)
  only the resolver log moves to RAM. Check the last successful counter
  snapshot and Console import separately from LAN and DNS sample times.
  Log truncation can discard unread queries. Keep gaps visible.
- If `/opt/bin/opkg` is unavailable, counter snapshots and LAN rollups select
  `/jffs/addons/router_configuration/traffic`. The isolated-channel spool
  and RAM windows never move to JFFS.
- Completed Console imports follow Console retention independently of router
  storage. Check the last successful import before planned maintenance.
- Local report output on stdout.
- Optional local `reports/` artifacts when called by health/report workflows.

## Dependencies On Other Modules

- Routing Core installs and invokes router counter scripts.
- Shared helpers provide router connection and device-label redaction.
- Health Monitor consumes traffic summaries for health snapshots.

## Failure Modes

A log can contain outgoing connections with no corresponding inbound profile.
The local operator formatter initializes empty profile and destination lists
before matching connections. Independent mobile counters remain redacted
and the health summary reports zero profiles when no inbound record matches.
This does not change the router requests or the machine accounting schema.

If the isolated-channel cron runs but its export stops updating with a SQLite
corruption error, verify an off-router copy of the database, sidecars if
present, and the JSONL export before recovery. Use the scoped
`isolated_channel_recovery` Ansible tag. The recovery command holds the sampler
lock, confirms corruption, archives the original files privately and replaces
only the SQLite store. It restores exported intervals and gaps within the
eight-day retention window. The next normal poll establishes fresh counter
baselines. Check that the next polls advance the stored baselines and that
new intervals and gaps reach the JSONL export.
Older evidence stays in the private archive. Missing samples remain gaps in
coverage. [Scoped recovery command](../../ansible/README.md)

The sampler records Snell as inactive when its enable marker is absent
and no verified instance is running.
Resumed sampling establishes a new baseline after an inactive period.

### LAN detail in RAM

The LAN conntrack sampler calculates deltas per connection tuple, including the
client port, before grouping by destination. Closing one parallel connection
must not reset a destination's aggregate and replay the surviving connection's
lifetime bytes. A decreasing counter or a new tuple without a witnessed start
initializes a baseline. The sampler retains all bounded connections in that
baseline even when the output fact limit is smaller.

On supported routers, [the passive listener](docs/traffic-observability.md#lan-connection-events)
supplies evidence of new connections between snapshots. A connection that
closes within the same window supplies its final counters. A new connection
still present at the next snapshot supplies its initial counters exactly once.
An interrupted observation, ambiguous tuple or missing counter can leave gaps.
An optional connection start links the original DNS answer while the kernel
confirms the same connection. A retained stream ID keeps its name until
continuity breaks. A legacy start alone expires after one hour. A terminal
event for an existing ID contributes only its last positive increment.
The experimental [DNS observer](docs/guarded-dns.md) uses verified replies
in bounded RAM. It requires explicit opt-in. The separate temporary trial
can also inspect visible TLS, QUIC Initial and redirect metadata. Unknown
and conflicting names stay out of name coverage.
Existing history contains no missing events to replay.

The DNS reader supports plain logs and numbered transactions, including
CNAME chains and replies across a poll boundary. See the [reader limits and
rollout order](docs/traffic-observability.md#cron-traffic-evidence) and the
[separate coverage measures](../traffic-intelligence/README.md#traffic-coverage).

The five-minute sampler publishes one batch per active poll under
`/tmp/ghostroute-lan-flow` (root-owned, mode `0700`). The window
`lan-flow-facts.tsv` holds up to 50,000 complete rows or 12 MiB, whichever
limit comes first. The connection baseline, status, lock and pending batch
share this volatile directory. A later poll finishes an interrupted publication
before calculating new deltas.
Allow additional RAM for the next batch, baseline and rollup calculation.
Sampling skips a cycle below 64 MiB available and rollups below 128 MiB.
The rollup lock protects staging and cleanup. Each published layer is replaced
atomically. If publication stops between layers, check their timestamps and
wait for one complete pass before comparing layers.

The [client interval report](docs/traffic-lab.md#client-intervals-in-ram)
keeps a separate rolling day of per-lease connection deltas in RAM. The first
successful dump establishes identity and counter baselines. Its operator
command is `bin/traffic-lab clients`. It never adds firewall and flow bytes.
Use [`bin/traffic-lab continuity`](docs/traffic-lab.md#sampling-continuity)
to distinguish a missing ledger from an early event flush or a skipped
classifier. Only full windows qualify for the daily publication check.

A reboot clears the window in both storage modes. Look for
`baseline_initialized` in `lan-flow-facts.status` and a new `lan-flow-facts.prev`
after the first successful observation. A subsequent measured increase produces
detail. The six-hour rollup reports `missing_source` while the window is empty
and leaves any existing layers intact. Never seed the new window from retired
disk files. Follow the [storage recovery procedure](../recovery-verification/docs/usb-replacement.md#active-filesystem-errors)
if the filesystem reports errors.

Regular snapshot differences use `conntrack_connection_delta`.
Witnessed starts use `conntrack_event_delta`. Legacy grouped
`conntrack_snapshot_delta` rows in retained inputs are excluded by evidence
export and edge rollups. The evidence exporter issues a warning.
Do not use them to reconstruct historical app bytes. The independent LAN and
profile counters remain the volume sources. Test the actual router awk stages
with `python3 tests/test-lan-flow-connection-deltas.py` and the handoff with
`python3 tests/test-lan-flow-events.py` before deployment.
The collection suite also checks that exported destination rollups preserve the
byte totals and route split at every bucket size, and that isolated-channel
facts pass through the same export contract.

### Channel D log cursors

The Channel D log reader saves cursors after consuming complete records.
For unchanged nonempty logs it refreshes the cursor once a day. See the
[helper restoration checks](docs/traffic-observability.md#restoring-the-channel-d-log-reader)
before resuming collection after storage work.

### Traffic fact processing

`traffic-facts` indexes DNS answers by destination IP and route observations by
client and destination, with pre-parsed timestamps and bounded time lookup.
Indexing by client alone is insufficient: one busy client can otherwise trigger
a flow-by-route-log cross product and exceed the collection timeout. The join
preserves source-order ties, shared-answer ambiguity, port/protocol checks,
time-window boundaries and conflicting-outbound rejection. It never assigns
unmeasured bytes to applications.
Run `python3 tests/test-traffic-facts-index.py` for equivalence and bounded-size
regressions. A transport timeout can leave a report subprocess running on the
report host; verify its ancestry and age before terminating that report alone.

- Stale traffic snapshots.
- Missing counter chains after firewall restart.
- Device labels unavailable, causing redacted or unknown labels.
- Managed traffic visible on the wrong exit path.

## Tests

- Covered by `./tests/run-all.sh`, `modules/traffic-observatory/tests/test-router-rollups.sh`
  and health/report fixture tests.
- Live behavior is confirmed by `./verify.sh` and traffic report smoke checks.
- `python3 tests/test-traffic-measurement-core.py` checks the cross-channel byte
  contract, large counters, sensitive exit observations and LAN correlation isolation.

## Related Docs

- `modules/traffic-observatory/docs/traffic-observability.md`
- `modules/traffic-observatory/docs/llm-traffic-runbook.md`
- `modules/routing-core/docs/network-flow-and-observer-model.md`
