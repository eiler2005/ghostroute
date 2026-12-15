# Traffic Observability

For an optional side-by-side comparison see the [router traffic lab](traffic-lab.md).
It keeps new measurements in tmpfs and produces no additional volume facts.

## Isolated-channel accounting

### Common measurement contract

All channels use the same `traffic-evidence` → `traffic-facts` v3 → Console
pipeline. Each fact carries `measurement_kind` (`counter_delta`, `flow_sample`,
`completed_stream`, or `connection_event`), `sample_count`, and a nullable
`connection_count`. A counter interval is an observation, never a connection.
`connection_count` on a conntrack sample is the observed population at that
sample, not a count of unique connections across the reporting period.

`lib/traffic_measurements.rb` is the shared calculation module for the machine
pipeline. `traffic-evidence` uses its component-increment calculation for legacy
LAN and Home Reality histories. `traffic-facts` uses its counter adapters and
single volume-fact builder for LAN, Home Reality, anyT, Snell, Amn and completed
Channel D streams, then applies the same measurement and coverage calculations
to every fact. Fact IDs and the schema-v3 external contract remain stable.

An adapter extracts the source's identity, timestamp, byte components and scope;
it does not allocate traffic by destination popularity or by another channel's
route. New independently measured channel sources must enter this common path,
with a fixture covering reset/baseline behavior, large counters, overlapping
sources and absent observations. Shared relays alone cannot provide per-user
volume for B/C; M requires evidence from its separate service owner.

The existing isolated-engine spool additionally knows the process epoch and
discards intervals spanning a restart/reset. Legacy iptables histories lack
that epoch: decreasing components produce a gap and only independently observed
non-negative increments remain. These are source guarantees, not competing
channel-specific byte formulas. The protocol readers stay separate from runtime
maintenance: the LAN and Home Reality snapshot commands never invoke accounting
refresh; the scheduled maintenance and firewall/runtime owners still provision
their counters.

Volume, destination evidence, route evidence and client identity are independent:

| Source/channel | Byte source | Destination and selected-exit evidence | Remaining limit |
|---|---|---|---|
| Home Wi-Fi/LAN | Per-device route-counter deltas; sampled conntrack detail | Main sing-box redirect events joined to their source address; DNS answers scoped to the client | Direct traffic outside the proxy has no proxy event; conntrack and DNS are sampled. Policy/ipset membership alone is not actual-exit proof. |
| A/Home Reality | Encrypted ingress/profile deltas | Main sing-box profile/connection events | Ingress volume is not per-destination volume. |
| B | Independent ingress TCP samples | Main sing-box relay events | Shared relays cannot identify an end user. |
| C | Independent ingress TCP samples | Main sing-box authenticated ingress events | Socket counters alone cannot identify a profile. |
| D | Authenticated completed CONNECT-stream records | Main sing-box relay events | Relay identity is not automatically the ingress profile; long-running streams are counted only after completion. |
| anyT, Snell | Named user-counter deltas | Isolated engine logs, when connection logging is available | Separate user and outbound API counters cannot establish per-user route bytes. |
| Amn | Named peer-counter deltas, only while enabled | Isolated policy logs, when available | Shared TUN events do not identify a peer without independent evidence; do not enable this lab to fill a chart. |
| M | TCP samples from the owned service listener | Only the actual service owner can provide its exit evidence | A local forward is a service leg. Its bytes cannot establish Internet usage. |

`coverage.channels` lists every channel, including channels with no observation.
It reports volume status, volume/known-route/unknown-route bytes, sample counts,
connection events and destination status. `not_observed` means missing coverage,
not zero traffic, inactivity or a routing failure. Its period is the enclosing
facts window; it is not a replacement for channel health.

The route sampler reads each main and isolated policy log from its own byte
cursor. Connection IDs are scoped to their log owner. A process-start marker
clears prior ingress identity. A bounded overlap supplies ingress context
without emitting older outbound events. Existing eleven-column TSV remains readable.
New records append the observed source address, explicit channel and TCP/UDP
protocol. Both connection and packet-connection messages are supported.
Each facts response retains at most the latest 2,000 scoped connection events;
`coverage.connection_events_truncated` identifies a clipped event window. This
bound protects the small Console host from duplicating a full verbose event
history into every snapshot. Byte counters are not clipped by this detail cap.

Scoped connection events enter `traffic-facts` as `measurement_role=detail`,
`byte_confidence=not_measured`, and zero accounting bytes. Console displays their
volume as **not measured**, rather than an observed zero. These events can show a
destination and selected outbound without assigning any part of an overlapping
counter to that destination. Conflicting exit evidence in a correlation window
does not prove the route of a conntrack sample.
LAN route correlation rejects observations explicitly owned by another channel,
even when client address, destination, port and time coincide. Legacy unscoped
rows remain readable, but a known foreign ingress is not LAN route proof.
The dedicated `sensitive-out` tag is a VPS observation under the same rule as
`reality-out`; its connection events still carry no measured bytes.

The observer never changes log levels, starts a channel, enables an API or
restarts a process. A `warn`-only engine cannot supply ordinary connection
events. Enabling additional production telemetry is a separate change: verify
bounded log storage and process resources first, qualify a candidate locally,
then obtain explicit approval for affected channel interruptions. In particular,
do not simply switch anyT to `info`: its production watchdog treats oversized
logs as a containment condition. Preserve all issued imports and routing owners.

#### Opt-in bounded anyT/Snell connection logging

The reviewed controllers support `connection_events: true` in their existing
private `observability.json`. It defaults to disabled and changes only the
engine's log level. Existing statistics options, client settings, credentials,
listeners, TLS validation and policy projection stay unchanged. Stage the
matching projector and controller together; copying a candidate does not imply
approval to activate it.

The owning watcher checks the policy event log every two seconds and compacts
an oversized log at a two-MiB threshold to at most its last one MiB, retaining
the same inode. The engine logger and policy stdio use append mode. Other log
budgets and containment remain active. This is sampled, bounded diagnostic
history: compaction can discard events and does not make per-destination bytes
measured. The Traffic Observatory reader remains read-only.

Before activation, run the policy/lifecycle tests and
`python3 tests/test-channel-connection-logging.py`, validate the projected
candidate using the target engine, check the actual logger's append-mode file
descriptor and verify the approved client manifest. Activating anyT rebuilds
its policy and briefly disconnects current sessions for all eight profiles;
it requires explicit interruption approval. Existing QR/URI imports remain
valid. Keep inactive labs inactive. Verify application traffic and preserved
profiles afterwards. Roll back by removing only this optional flag and
reconciling the reviewed working controller under the same approved maintenance
scope; preserve statistics settings and client identities.

Verification:

```sh
python3 tests/test-universal-traffic-evidence.py
python3 tests/test-traffic-measurement-core.py
cd modules/ghostroute-console/app
node --test tests/universal-measurement.test.mjs
```

The optional isolated-channel sampler writes a private, bounded router spool.
Its exported JSONL contains symbolic profile slots, byte deltas and timestamps;
Channel D also includes the private operator-provided profile label. It never
exports AnyTLS credentials, Snell credentials, Amn keys,
Channel D usernames, destination addresses or request headers. The Console's
restricted router credential can read only the fixed sanitized export. The
machine contract remains `traffic-evidence --json` → `traffic-facts --json`
schema v3 → the Console pyramid.

The sampler runs every five minutes starting at minute 4. A disabled Snell
channel is recorded as inactive. If the cron runs and the export stops
advancing, check the SQLite store and follow the
[isolated sampler recovery procedure](../README.md#failure-modes).

- anyT and Snell use separate, loopback-only sing-box statistics APIs. User
  counters, inbound counters and outbound counters overlap. Only the named
  user counter becomes a client fact; the diagnostic anyT user is excluded.
- Amn reads `get=1` from its own local userspace interface and keeps only byte
  counters mapped to the eight known peer slots. The diagnostic peer and all
  key material are discarded in memory. The sampler never starts Amn; its
  disabled state is not recorded as zero traffic.
- Optional Channel D accounting uses a filtered local Caddy access log. It
  counts authenticated, completed HTTP/2 or HTTP/3 CONNECT streams, including
  protocol padding. A long-running connection appears only after it closes;
  HTTP/1 hijacking and missing profile mappings are coverage gaps. The Caddy
  file omits the request and response-header objects, uses private permissions
  and bounded, uncompressed rotation. The sampler does not export the private
  username-to-slot map.
- A baseline, restart, reset, missing collector or invalid record is a coverage
  gap. A process is identified by boot ID, PID and process start ticks; an API
  sample is discarded if the instance changes during the query. Counter
  updates and the spool cursor are committed atomically. On healthy writable
  USB the router retains up to eight days of intervals and gaps. During
  read-only recovery, a reboot clears the RAM log mount and its spool.
  Console aggregate retention is capped separately at 90 days.
- A completed interval is assigned to its end time. If it crosses a reporting
  boundary, the result has interval-level precision, not exact midnight
  attribution. Older traffic that was never measured cannot be recovered.
  Counters from different layers have different overhead and must not be added
  to another observation of the same traffic or reconciled to VPS interface
  bytes as if they were identical. Per-client direct/VPS attribution remains
  unknown without independent evidence.

### Channel observations and recovery

After storage recovery check the executable stats client, the sampler's
library files and the freshness of **each** engine in the five-minute job.
A reachable listener alone says nothing about the statistics API.
An active strict Snell instance can outlive its optional marker. Accept it
only with the reviewed digest, executable, arguments and process generation.
A missing process with no marker is inactive. A failed read is unavailable.
The first successful sample establishes a baseline. Never publish lifetime
totals for the missing interval.

The summary and daily readers check each counter file under the USB log
root before falling back to an old internal export. A restored filesystem
can contain the entire history without the package manager. Test the
readers with `tests/test-traffic-summary-midnight.sh`. During a transition
an older reader may still need the three original TSV paths. Use links
only for absent paths to the same regular, owner-only counter files.
Check file identity after rotation. Never maintain a second writer or
copy the series back to flash. Remove only verified compatibility links
after all readers have switched. Refresh the fixed Console reader policy
as described in the [router access procedure](../../../docs/console-router-ssh-access.md).

Home Reality matches both directions of the same ingress address to a
unique authenticated profile. Read the log date in the emitting clock
(UTC or router local). With an empty map, read the rule file by filename.
Use only a single matching RETURN rule in each direction. Multiple profiles
behind an address remain anonymous. An intervening change of owner breaks
the delta. Discard old malformed rows before label lookup. The controlled
snapshot and the fixed Console SSH reader have separate deployment cycles.
The summary and daily report split an address into consecutive runs of
one profile. A later anonymous sample cannot erase an earlier confirmed
interval. Reappearance after another owner starts a new baseline. The
summary uses the same fixed sampler as the v3 SSH reader.

`lib/channel_transport.py` checks configured A, B, C and M listeners,
[process socket inodes](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html)
and [established sockets](https://docs.kernel.org/networking/proc_net_tcp.html)
on both sides of one conntrack read. Use the reply tuple for the accepted
IPv4 socket. Exclude redirect, shared relay, management and second-hop
listeners. Take nondecreasing directional deltas for the same socket across
two polls at most 420 seconds apart. A new baseline, an inactive source, a
read failure and a live listener without a repeated socket have different
states. Even a measured zero applies only to the matching subset. Short
connections, closed tails and native IPv6 are outside this sample.

The private RAM journal retains 288 batches and the latest socket digests.
Keep `publish-channel-observations` absent beside the sampler during shadow
evaluation. Upgrade and verify all v3 readers first. Only then enable the
marker to include the last 12 batches in the existing sanitized export.
Only lane, status, timestamps and optional byte counts cross this boundary.
They pass through `coverage.channel_observations` and never generate clients,
destinations, route evidence or additional device bytes. To roll back,
remove the marker, wait for a successful export without observation records,
then restore compatible reader and sampler versions from Git. Keep engine
identities and the profile counter database intact.

### Installation and rollback

Build the small ARM64 stats client into ignored operator storage, run the
sampler and channel fixture tests, and install the optional observer:

```sh
mkdir -p reports/console-channels
cd modules/traffic-observatory/tools/channel-stats
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -buildvcs=false \
  -o ../../../../reports/console-channels/ghostroute-channel-stats .
cd ../../../../ansible
ansible-playbook playbooks/27-isolated-channel-sampler.yml
```

Installation saves the previous supervisor and does not activate collection or
restart a channel. Before enabling statistics, validate loopback listeners and
candidate policy files on the router, preserve the private rollback files and
confirm that anyT and Snell settings and client imports have not changed. The
reviewed controller uses a separate private `observability.json` per process;
never insert statistics settings into the approved anyT profile settings or
change credentials. Enable and verify channels sequentially. These changes
restart the affected channel and require the operator's explicit interruption
approval under the production channel contract. The sampler's `enabled` marker
and its isolated five-minute cron are enabled only after successful checks.

The sampler playbook installs the two rollback helpers in its private runtime
directory. With the corresponding private backup present, the following
operator commands restore the prior controller and optional statistics file,
then restart only the named channel:

```sh
/opt/bin/python3 /opt/etc/ghostroute-observability/activate-anyt-stats.py rollback
/opt/bin/python3 /opt/etc/ghostroute-observability/activate-snell-stats.py rollback
```

Recheck authenticated anyT and Snell traffic, policy freshness and retained
imports after rollback. To disable collection without changing channel
configuration, remove the sampler's private `enabled` marker and its
`IsolatedChannelCounters` cron entry; retain the spool and backups until their
retention or an explicitly approved cleanup. Restore the saved supervisor and
restricted router gate/policy together when rolling back their changes.

### Live event timestamps

`live-events-report` treats timestamps with an explicit UTC offset as
absolute times. For lines without an offset the Ruby parser uses the
router's log timezone (`GHOSTROUTE_TRAFFIC_WINDOW_TZ`, default
`Europe/Moscow`). A VPS set to UTC must still interpret the router's local
clock correctly. During January, a December syslog entry without a year
belongs to the preceding year. Native fractions take priority over the
stable order added within a second.

After a [Console reset](../../ghostroute-console/docs/operator-runbook.md#explicit-traffic-history-reset),
compare source times with the cutoff and collection time. Live events
whose only timestamp is the collection time are excluded. The tail cursor
still advances. Updating the parser alone leaves stored timestamps as they
were.

### Restoring the Channel D log reader

Defer updates to `channel_d_spool.py` while the filesystem reports errors.
First complete [offline storage recovery](../../recovery-verification/docs/usb-replacement.md#active-filesystem-errors)
and verify that `/opt/etc` and `/opt/var/log` use the healthy writable volume.
Keep an encrypted off-router copy of the installed helper, SQLite store and
sidecars, sanitized JSONL export and private profile mapping.

Run `python3 modules/traffic-observatory/tests/test_channel_d_spool.py` locally.
The source is `modules/traffic-observatory/lib/channel_d_spool.py`. The full
`27-isolated-channel-sampler.yml` playbook installs it as
`/opt/etc/ghostroute-observability/channel_d_spool.py` with mode `0600`.
Neither `traffic_cadence` nor `isolated_channel_recovery` installs this helper.
For an approved helper-only update, compare the installed sampler and
`channel_d_log.py` with the reviewed versions, then replace only the helper
atomically between polls. The sampler imports it on each run. Keep the existing
profile map and cursors. No Channel D restart or accounting activation is needed.

Keep archived access logs outside the active log directory after migration.
Sample identities include the device, inode and byte offset. Copying an old
log to another filesystem can replay previously imported intervals under new
IDs. Verify two scheduled polls, the JSONL export and a completed authenticated
stream when available. An idle log can retain its cursor timestamp for a day.
If the update fails, restore the saved helper and check the next poll.

## Reporting overview

Этот документ описывает систему отчётности GhostRoute: как понять, сколько
трафика прошло через домашний интернет, сколько ушло через VPS, какие
устройства и приложения создают основную нагрузку, и не появились ли ошибки
маршрутизации.

Цель отчётов — дать один понятный operational view по всей схеме:

```text
Home Wi-Fi/LAN device
  -> ASUS router
  -> either VLESS+Reality -> VPS
  -> or approved regional egress direct

Home Reality ingress client
  -> home IP :<home-reality-port>
  -> ASUS router
  -> either VLESS+Reality -> VPS
  -> or approved regional egress direct

Channel C device
  -> dedicated VPS hostname :443
  -> HTTPS/Naive-compatible backend
  -> Internet
```

`Home Reality ingress client` — это не обязательно телефон и не обязательно
LTE. Это любой клиентский профиль, который вошёл на роутер через TCP/<home-reality-port>:
iPhone по LTE, MacBook по Wi-Fi, ноутбук в другой сети и т.д.

---

## What The Reports Answer

| Question | Where to look |
|---|---|
| Сколько всего прошло через физический WAN/ISP интерфейс роутера? | `EXIT SUMMARY -> WAN total` |
| Сколько пользовательского трафика видит GhostRoute accounting? | `EXIT SUMMARY -> Client observed total` |
| Сколько ушло через VPS? | `EXIT SUMMARY -> Via VPS` |
| Сколько осталось в российском direct-интернете? | `EXIT SUMMARY -> Via home RU direct` |
| Кто из пользователей шёл через A/B/C и в какие приложения? | `USERS / APPS BY CHANNEL` |
| Сколько у конкретного LAN-пользователя было GiB и какие app families видны? | `USERS / APPS BY CHANNEL -> LAN/Wi-Fi users` |
| Какие домашние Wi-Fi/LAN устройства больше всего используют VPS? | `LAN/WI-FI DEVICES` |
| Какие Home Reality ingress профили активны? | `HOME REALITY INGRESS CLIENTS` |
| Какие сайты/приложения популярны через ingress? | `SITES / DESTINATIONS` |
| Какие назначения вышли через VPS? | `Popular via VPS` |
| Какие назначения вышли через home Russian IP? | `Popular via home RU direct` |
| Мог ли российский сайт уйти через VPS? | `ROUTING MISTAKES / CHECKS` |
| Не ушёл ли managed-сайт напрямую? | `ROUTING MISTAKES / CHECKS` |
| Есть ли DNS-like direct-out внутри Home Reality? | `ROUTING MISTAKES / CHECKS` |

---

## Reporting Layers

Sensitive sites mode adds a `sensitive-out` VLESS path. Router route evidence
and live events preserve this tag while classifying it as `VPS`, so
`traffic-facts --json` remains schema version 3. Live evidence labels the rule
`SENSITIVE_SITES`; the general `reality-out` tag remains distinct. Operator
`traffic-report` counts both as proxied traffic and remains a debug surface,
not a new machine consumer. See
[the mode contract](../../routing-core/docs/sensitive-sites-mode.md).

GhostRoute intentionally separates three layers:

| Layer | What it measures | Byte quality |
|---|---|---|
| Interfaces | `wan0`, `br0`, Wi-Fi radios | exact kernel counters |
| LAN/Wi-Fi devices | traffic from home devices split into VPS vs RU direct | exact mangle byte counters, best-effort per device |
| Home Reality ingress | encrypted TCP/<home-reality-port> ingress plus sing-box split logs | ingress bytes exact; per-destination VPS/direct bytes estimated |

Why some numbers are estimated:

- The router knows exact bytes that entered through TCP/<home-reality-port>.
- sing-box logs show which destination used `reality-out` or `direct-out`.
- sing-box logs do not currently expose exact bytes per destination.
- Therefore destination-level traffic is marked `Est. traffic` and is allocated
  by connection share. This is good enough for popularity and routing review,
  but not billing-grade per-site accounting.

Important accounting rule:

- Traffic volume is the primary signal. Always read the MiB/GiB value first.
  Percentages are reference context only: they help compare rows quickly, but
  they are not the accounting base.
- JSON reports expose destination accounting coverage explicitly through
  `destination_attribution_coverage`. Concrete destination rows plus synthetic
  `Unknown/Unattributed ...` rows describe the observed total, while unknown
  rows use `destination_evidence=none` and
  `allocation_basis=unattributed_bucket` to avoid false per-site precision.
- LAN/Wi-Fi destination rows may use `allocation_basis=dns_family_share`.
  Those rows combine exact per-device byte counters with per-device DNS family
  shares. They are useful for operator attribution and UI ranking, but remain
  estimated per-destination bytes rather than billing-grade domain counters.
- DNS-interest families without a device byte source are investigation hints
  only. They may explain which families are likely active, but they do not
  become byte attribution unless a byte source proves the client/device total.
- `WAN total` is the physical ISP-interface volume. It includes everything that
  crossed `wan0`.
- WAN usage and client activity have different measurement points. Their
  difference cannot identify local traffic or missing application bytes.
- `Client observed total` is the user-facing base for the report: LAN/Wi-Fi
  device traffic plus Home Reality ingress traffic.
- `Via VPS + Via home RU direct + Other/unresolved` should add up to
  `Client observed total` within rounding.
- `WAN total` is not expected to equal that split. For Home Reality ingress the
  same user flow crosses WAN twice: client -> home router, then router ->
  VPS/site. Router/background traffic can also be present.

## Current Routing Context

| Source | Egress | Accounting note |
|---|---|---|
| LAN/Wi-Fi (`br0`) | REDIRECT `:<lan-redirect-port>` -> sing-box -> Reality for matched TCP destinations | Device byte accounting is best-effort; `RC_LAN_REALITY_*` mangle counters provide the `Via Reality` view |
| Home Reality ingress clients | home IP `:<home-reality-port>` -> sing-box home Reality inbound -> managed split | First-hop network sees the home IP; `RC_MOBILE_REALITY_*` counters show encrypted Home Reality ingress bytes by source IP/profile |
| Channel C1 Shadowrocket / 1-SR | home IP `:<channel-c-shadowrocket-public-port>` -> sing-box HTTP inbound -> managed split | Works now on the tested iPhone. First-hop network sees the home Russian IP and TLS/HTTPS CONNECT traffic, not the VPS. |
| Channel C1 sing-box / native Naive | home IP `:443` -> sing-box Naive inbound -> managed split | Router side is ready, but tested iPhone SFI/sing-box `1.11.4` cannot run outbound type `naive`; keep native profile generation disabled until an iOS client supports Naive outbound. |
| Router `OUTPUT` | main routing unless an explicit proxy is used | Router-originated traffic is not transparently captured to avoid proxy loops |
| WAN/default | ISP WAN | Non-matched traffic remains direct |

Legacy WireGuard (`wgs1` + `wgc1`) is retired in normal operation. `wgc1_*` NVRAM remains as cold fallback only; active reports should not depend on a live WireGuard interface.

## Observer Semantics

`ifconfig.me`, anti-fraud checkers, and "VPN suspicion" pages report the
website-facing exit. For managed domains that exit is intentionally the VPS
VPS, so these tools can report VPS datacenter/suspicious. That does not
contradict the mobile-ingress goal: LTE carriers see the iPhone connecting to
the home ASUS IP first.

For local Russian services that are not in `STEALTH_DOMAINS` or
`VPN_STATIC_NETS`, traffic remains direct through the home WAN. This applies to
both LAN clients and mobile clients that entered through Home Reality. Those
services should see the home Russian IP, not VPS. If a Russian service
unexpectedly sees VPS, check whether its domain or CDN CIDR was added to the
managed catalog.

For the full end-to-end workflow and observer table, see
[modules/routing-core/docs/network-flow-and-observer-model.md](../../routing-core/docs/network-flow-and-observer-model.md).

---

## Tools

| Tool | Purpose |
|---|---|
| `./verify.sh` | compact live health summary |
| `./modules/ghostroute-health-monitor/bin/router-health-report` | sanitised Markdown state for humans/LLMs |
| `./modules/ghostroute-health-monitor/bin/router-health-report --save` | local report snapshot + local journal + router-side copy |
| `./modules/ghostroute-health-monitor/bin/live-check` | canonical short live A/B/C health check for humans and LLMs; text/JSON, logs to `reports/live-check/`, optional `--active-probe` |
| `./modules/traffic-observatory/bin/traffic-report check` | compatibility lightweight A/B/C channel check; prefer Health Monitor `live-check` for health decisions |
| `./modules/traffic-observatory/bin/traffic-summary --json today` | lightweight current-day counter summary for frequent Console Dashboard collection |
| `./modules/traffic-observatory/bin/traffic-evidence --json today` | raw machine evidence: LAN flow samples, DNS query/answer evidence, route evidence and warnings |
| `./modules/traffic-observatory/bin/traffic-facts --json today` | machine-readable Console contract v3: clients, traffic facts, DNS links, attribution gaps, coverage and evidence |
| `./modules/traffic-observatory/bin/traffic-report [period]` | operator/debug usage report: exits, paths, devices, Home Reality ingress clients, destinations, routing checks |
| `./modules/traffic-observatory/bin/traffic-report channel-a|channel-b|channel-c` | filtered variant of the lightweight live channel check |
| `./modules/traffic-observatory/bin/traffic-daily-report` | period backend for saved day/week/month snapshot periods |
| `./modules/dns-catalog-intelligence/bin/catalog-review-report` | advisory review of domains/static networks |
| `./modules/dns-catalog-intelligence/bin/dns-forensics-report` | hourly DNS-interest snapshots |

Use `traffic-summary`/`traffic-facts` for machines and `traffic-report` for
operator-readable debugging:

```bash
./modules/traffic-observatory/bin/traffic-summary --json today
./modules/traffic-observatory/bin/traffic-evidence --json today
./modules/traffic-observatory/bin/traffic-facts --json today
./modules/traffic-observatory/bin/traffic-report today
./modules/traffic-observatory/bin/traffic-report yesterday
./modules/traffic-observatory/bin/traffic-report week
./modules/traffic-observatory/bin/traffic-report month
./modules/traffic-observatory/bin/traffic-report 2026-04-25
```

### Traffic Facts v3

Console consumes `traffic-facts --json` (schema v3). By default it reads raw
`traffic-evidence --json` (schema v1). The exporter selects the requested
window from retained observations. A historical request cannot restore LAN
detail lost to eviction or reboot. The v3 output includes the following fields.

- `clients[]`: observed client/device identity and exact route byte totals where
  counters exist.
- `traffic_facts[]`: normal rows shaped as
  `client/device -> ip/domain -> route -> bytes -> DNS/route evidence`.
- `dns_links[]`: best-effort `domain -> answer_ip -> flow.destination_ip`
  correlation. Links require matching client evidence when present, matching
  answer/destination IP, a DNS event before the flow, and a bounded correlation
  window. Shared CDN answers stay low confidence, and IP-only rows remain
  IP-only; the pipeline must not invent a domain from an address.
- `attribution_gaps[]`: accounting debt such as unattributed LAN buckets. These
  rows are not normal client traffic facts and must not appear in Top clients.
- `coverage`: observed, attributed and unattributed byte coverage by scope.
- `collector_metrics`: command timing and source row counts for watchdogs and
  Console freshness diagnostics.

Every fact carries evidence fields: identity confidence, byte confidence,
destination confidence, allocation basis, evidence level, source list, route
source/basis, matched ipset, intended route, route verification, route status,
DNS link confidence, DNS status, DNS timestamp source and accounting status.

LAN device counter intervals supply volume and their measured route split.
When an interval covers a sampled LAN connection, `measurement_role=detail`
keeps that observation out of the volume total. An uncovered sample can
contribute observed bytes as volume. Policy and ipset matches establish
intent. A sampled destination needs matching outbound evidence to verify
its route. Unverified destination bytes stay in `unknown_bytes`. Every fact
must satisfy `bytes = via_vps_bytes + direct_bytes + unknown_bytes`.

Home Reality profile counters supply volume. The machine exporter keeps
destination and route unknown for those bytes even if a log contains
connection events. For `today`, `week` and `month`, the evidence reader may
append current LAN and Home Reality counters to a temporary copy. It leaves
the original histories and accounting rules untouched. Unprofiled Home
Reality counters remain diagnostic evidence.

Keep these boundaries stable:

- `intended_route` is policy/ipset intent: `VPS`, `Direct` or `Unknown`.
- `route_verification` is the detailed compatibility value:
  `verified_vps`, `verified_direct`, `counter_allocated`,
  `ingress_route_allocated`, `intent_only`, `mismatch` or `unknown`.
- `route_status` is the GUI-friendly status: `verified`,
  `counter_allocated`, `intent_only`, `mismatch` or `unknown`.
- `accounting_status` is only `ok` or `accounting_error`.
- `dns_status` is `exact`, `shared`, `no_match` or `approximate_ts`.
- `dns_ts_source` preserves the precision of the original record. The router
  emits `source_seconds`, `source_timestamp` or `snapshot_approx`. Older data
  can contain `parsed_log`. A fallback timestamp caps confidence.

The allocation labels above are retained for compatibility. The current
evidence pipeline does not distribute counter bytes by connection share.

Domain correlation comes from DNS evidence in `traffic-facts`; the router only
writes read-only bottom-layer evidence and status/gap files. DNS TSV/JSON uses
`event_type` for query/answer semantics; do not rename that field to `rcode`.
Traffic interpretation such as category, provider, recommended action or human
explanation belongs in the separate Traffic Intelligence layer, not in
`traffic_facts`.

`traffic-report --json` remains a compatibility output for older consumers, and
human `traffic-report today/week/month/check` keeps its operator-facing text.
New read models should prefer `traffic-facts`.

Use the lightweight channel check when the question is only “does the current
path work?”:

```bash
./modules/ghostroute-health-monitor/bin/live-check
./modules/ghostroute-health-monitor/bin/live-check --json
./modules/ghostroute-health-monitor/bin/live-check channel-c
./modules/traffic-observatory/bin/traffic-report check
```

The short check verifies the live chain, not only counters:

- Channel A/LAN: sing-box `redirect-in` listener and `br0` NAT REDIRECT.
- Channel A/Home Reality: public listener, INPUT allow, sing-box `reality-in`
  split to `reality-out` for managed sets and `direct-out` fallback.
- Channel B: home-first ingress listener, INPUT allow, and dedicated
  `channel-b-relay-socks` split rules.
- Channel C: C1-Shadowrocket HTTPS CONNECT listener/redirect/INPUT/split plus
  native Naive listener/split status.
- Domain sanity: one managed checker domain is present in dnsmasq catalog and
  sing-box rule-set; one direct checker domain is present in `domains-no-vpn`.
- Reality cover SNI: router sing-box config still uses the expected client
  cover SNI and approved router-side handshake target.
- Evidence: recent sanitised sing-box log tail for each active channel.
- Optional `--active-probe`: bounded managed/direct/SNI probes for cases where
  the default check is green but a user still reports a symptom.

Use `router-health-report` when you need one compact state document for humans
or LLM handoff:

```bash
./modules/ghostroute-health-monitor/bin/router-health-report
./modules/ghostroute-health-monitor/bin/router-health-report --save
```

Use `dns-forensics-report` when the question is “who queried what around this
hour?”. DNS forensics show interest, not traffic volume:

```bash
./modules/dns-catalog-intelligence/bin/dns-forensics-report 2026-04-26T13
```

---

## Starting a new accounting period on the Console host

`traffic-evidence`, its default consumer `traffic-facts`, and `traffic-summary`
can start accounting from a saved set of counter readings. Set
`GHOSTROUTE_TRAFFIC_ORIGIN_DIR` to an absolute directory. Only the installed
`/opt/ghostroute-console/repo` checkout automatically uses its sibling
`/opt/ghostroute-console/traffic-origin` when present and the variable is
unset. Other checkouts keep their existing behavior by default.

Collect a complete set in a private staging directory. Keep it outside the
repository and publish it as one unit while imports are paused. Use a real
directory and regular files owned by root or the reporting user. Recommended
modes are `0750` and `0640` with a dedicated reader group. Group and other
users must have no write permission. Keep the four files below together.

- `cutoff.txt` contains one UTC second in `YYYY-MM-DDTHH:MM:SSZ` form.
- `interface-counters.tsv` contains at least one `time|interface|rx|tx` row.
- `lan-device-counters.tsv` contains the timestamp followed by each raw LAN
  reading, including the optional pair of MAC and hostname fields.
- `mobile-reality-counters.tsv` contains `time|ip|profile|up|down` rows.
  Preserve the profile associated with each reading.

Include one reading per interface or source IP at or after the cutoff.
Use whole-second timestamps with an explicit UTC offset or `Z`, and
non-negative integer counters. The two client files can be empty if there
were no sources. The limit is 4 MiB per file. An incomplete or malformed
origin stops the report. Removing the automatically discovered directory
would expose retained history to subsequent imports.

Each window starts at the later of its requested start and the cutoff.
Earlier periods are empty. Counter intervals require two readings inside
the window. For each key the saved reading supersedes history through that
second. DNS and route events must follow the cutoff. Isolated intervals
must start at or after it. LAN flow rows carry only their end time, so the
reader omits the first retained batch at or after the cutoff across all
clients. Eviction or reboot can make that first surviving batch newer.

This boundary leaves router files and counters intact. It does not purge
Console storage or alter independent reports. The [Console reset](../../ghostroute-console/docs/operator-runbook.md#explicit-traffic-history-reset)
uses a separate `traffic-origin/cutoff.txt` under the Console data directory
to filter imported DNS windows, live events and router rollups. Keep both
cutoffs aligned. Prebuilt evidence supplied directly to `traffic-facts`
bypasses the evidence reader.

## Device Labels

Traffic and DNS reports share one local device label source:

```text
secrets/device-metadata.local.tsv
```

Format:

```text
# ip-or-key|friendly alias|device type
<lan_client_ip_1>|owner-a laptop|laptop
<lan_client_ip_2>||tablet
<lan_client_ip_3>||tablet
iphone-1|owner-a|Home Reality profile
iphone-2|owner-b|Home Reality profile
macbook|owner-a laptop|Home Reality profile
c1_iphone_1|owner-a|Channel C Shadowrocket profile
```

The shared parser lives in `modules/shared/lib/device-labels.sh` and is exposed
through the module-native `modules/shared/lib` helper. These reports consume the same map:

- `./modules/traffic-observatory/bin/traffic-report`
- `./modules/traffic-observatory/bin/traffic-daily-report`
- `./modules/dns-catalog-intelligence/bin/dns-forensics-report`

Use stable client/profile keys such as `iphone-1`, `macbook` or `c1_iphone_1`
instead of generated report aliases like `mobile-client-01`; the generated
number can change when the active client set changes.

Default output stays redacted (`lan-host-01`, `mobile-source-01`). If a stable
profile key has a local alias, mobile rows may show it as context, for example
`mobile-client-01 (owner-a)`. For trusted local inspection set
`REPORT_REDACT_NAMES=0`; then LAN rows show aliases/types such as `iPad`,
`Windows laptop`, or `Office desktop (Windows PC)`.

---

## Health Invariants

`router-health-report` now expects:

```text
STEALTH_DOMAINS exists
VPN_DOMAINS absent
VPN_STATIC_NETS exists
sing-box REDIRECT listener :<lan-redirect-port> exists
sing-box home Reality listener :<home-reality-port> exists
LAN TCP REDIRECT rules exist for STEALTH_DOMAINS and VPN_STATIC_NETS
LAN UDP/443 DROP rules exist for STEALTH_DOMAINS and VPN_STATIC_NETS
legacy fwmark 0x2000/table 200/singbox0 are absent
fwmark 0x1000/0x1000 -> wgc1 is absent
RC_VPN_ROUTE is absent
wgs1/wgc1 runtime interfaces are absent or disabled
wgc1 cold-fallback NVRAM fields are preserved
```

This is intentional drift detection. If the report complains about `VPN_DOMAINS`, `RC_VPN_ROUTE`, `0x1000`, `wgs1`, or `wgc1` runtime hooks, the router has slipped back toward the retired WireGuard path.

---

## Snapshot Collection

### `cron-traffic-evidence`

Every five minutes this job runs the DNS reader, the LAN sampler and
the route-log reader in that order. The LAN sampler starts bounded
[connection and name observers](#lan-connection-events) for the next interval. Both storage modes use a dedicated
[LAN window in RAM](../README.md#lan-detail-in-ram). The two log readers use
`/tmp/ghostroute-traffic-evidence`, a root-owned directory with mode `0700`.
Each private window, `dns-query-facts.tsv` and `sing-box-route-evidence.tsv`,
holds at most 20,000 complete rows or 4 MiB, whichever comes first. The readers
keep their cursors, status files, locks and scratch data in the same directory.
They leave the service logs and retired on-disk evidence files untouched.

On installation or after reboot, the first poll of each available log sets
its cursor at the end. The corresponding TSV appears after the first new
event. A normal poll reads up to 512 KiB of new data per source, with a limit
of 4,000 DNS lines and 5,000 lines per route log. The readers may use
up to 16 KiB of preceding context. A partial final line waits for completion.
Rotation or truncation can lose events beyond the bounded read. A skipped
poll leaves the prior window and cursor available for the next run.

If the DNS reader reports `backlog_pending` and wrote rows, the scheduler
may read up to three more batches from the committed cursor before sampling
LAN counters. Each extra start requires at least 128 MiB available, both
one- and five-minute load averages at most 6 and less than eight seconds
elapsed in the job. A batch that has started can finish. No extra reads
start on failure, zero rows or insufficient headroom. The five-minute
schedule, RAM limits, disk writes and number of successful counter samples
stay the same. Persistent backlog can still cost names when logs rotate.

The DNS reader records queries separately from address answers. An A or
AAAA request can yield several addresses. Only `reply` and `cached` lines
qualify. Negative responses, `cached-stale` and alias markers alone supply
no address. The response must follow the request within ten seconds on the
same date and offset. A contiguous poll can recover up to 256 complete log
lines within the overlap, without emitting duplicate queries. The cursor
holds a count. A change of inode or failed digest check drops the context.

- Plain logs require the same normalized name and record type. When two
  clients request that name and type within ten seconds, the reader waits
  for a quiet interval before accepting a new mapping. Fallback timestamps
  carry `snapshot_approx` and cannot provide cross-poll context.
- The managed DNS logging fragment uses [`log-queries=extra`](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html).
  The reader checks resolver process, query number, requester address and
  source port, plus transport when present. A valid CNAME marker for the
  original question permits an address under the canonical name in that
  same transaction. The result uses the name the client requested.
  Adjacent lines alone never link an alias. The source port and serial
  stay out of the evidence TSV and Console payload.

The collector never edits resolver settings. Install compatible readers
(including DNS catalog discovery) before changing an existing logging
fragment. Confirm the log target uses RAM, allow for longer lines and check
the cursor for backlog. Test the effective resolver configuration and check
the protected channels before and after a managed service change. Roll back
the fragment to `log-queries` before restoring an older catalog reader.
Plain and tagged records may coexist during a transition.

The query-to-answer check is separate from the default ten-minute window
that `traffic-facts` uses to link a prior DNS answer to a flow sample.
A cache hit may explain an existing byte delta. A DNS observation alone
never adds traffic. Existing history cannot recover skipped address lines.
Run `bash tests/test-dns-query-snapshot.sh` for the incremental log fixtures.

Check `dns-query-facts.status` and `sing-box-route-evidence.status` for
`initial_baseline`, `backlog_pending`, `history_clipped`, `memory_low` or
`load_high`. Each log reader checks for at least 64 MiB of available memory
and a one-minute load average of at most 6 before reading its sources.
Quiet polls leave the TSV unchanged. Only successfully imported observations
survive on the Console host after eviction or router reboot. The separate
DNS forensics archive has its own lifecycle.

### LAN accounting maintenance

`lan-traffic-accounting-refresh` owns the counter hooks. For LAN uploads the
former PREROUTING jump ran only while a connection was unmarked. Once marked,
later packets of the same connection skipped the counter. The current owner
keeps the existing marks and counts original-direction DNAT packets arriving
from the LAN at the redirect listener. A single INPUT jump covers overlapping
destination sets. Direct listener access, forwarded traffic and replies do
not match that jump. The per-device chains and their cumulative values remain
in place. Download counters and the direct FORWARD path are independent.
A redirect counter measures the local proxy leg only. It cannot prove a
specific application, remote exit or final delivery.

With an authorized maintenance window and a passing anyT check, install the
tested owner and run it once. Verify one INPUT jump to `RC_LAN_REALITY_OUT`,
no remaining legacy jumps for the managed sets, both original mark rules,
and growing client counters. Check that the forwarding and NAT rules are
unchanged and repeat the authenticated anyT check. An unsupported matcher
falls back to the old first-packet rules. A failed or interrupted switch
between hooks can miss packets. Check actual rules before trusting totals.

For Git rollback run the **new** owner with `--legacy-out` first. Verify
that the INPUT jump is gone and each of the two previous accounting jumps
precedes its mark. Then restore the prior file from Git before the next
maintenance cycle. Running the old script alone could enable both counting
paths. Do not flush counters or recreate old traffic from the corrected rate.

### LAN connection events

After a successful baseline the same cron job starts `lan-flow-events.py`
when the optional Python runtime is available. The process runs at low
priority with bytecode writes disabled. It passively reads IPv4 TCP/UDP
conntrack notifications for DHCP clients and public destinations. No packet
payloads, routing changes or additional persistent log are involved.

The listener locks the baseline inode. It keeps at most 6,000 tuples in RAM.
The cron job supplies the same absolute deadline to all three observers,
five seconds before the next poll. A delayed poll shortens their observation
window. An already missed deadline suppresses a late listener. Clock
jumps, truncated messages, receive errors and capacity overflow discard
the batch. The private handoff in `/tmp/ghostroute-lan-flow/lan-flow-facts.events`
is published by rename and claimed once. An inode mismatch, incorrect start
date, handoff older than 45 seconds or start more than 330 seconds ago
invalidates it. A continuous connection can cross local midnight. The
five-minute delta belongs to its end date. After a load-related skip the
cron job makes one retry after 15 seconds with the same resource limits.

| Observation | Increment |
| --- | --- |
| Existing tuple and nondecreasing directional counters | Subtract each previous counter |
| Witnessed creation absent from baseline, still open | First snapshot counters once |
| Creation and deletion with matching ID, absent at both endpoints | Both final 64-bit counters |
| Terminal event for a previously sampled ID and tuple | Subtract the last baseline from both terminal counters once |
| Conflicting ID, reused tuple, reset or missing terminal counter | Reject disputed increment |

A separate bounded, read-only conntrack dump verifies continuity. A raw
kernel ID and local port stay in private RAM. A new connection gets an opaque
stream key before grouping. Equal parallel increments stay separate even
when destination, time and byte count coincide.

The sampler reads the selected LAN source set once per poll. It caches
destination membership only for TCP and UDP/443. It resolves policy intent
per flow, even for clients sharing a destination.

| Observation | Intended route |
| --- | --- |
| Selected LAN source, public TCP or UDP | VPS under the selected-client policy |
| Ordinary LAN TCP | VPS on a managed match, otherwise Direct |
| Ordinary LAN UDP/443 with managed match | Unknown because the policy drops the attempt |
| Other ordinary LAN UDP | Direct |
| Missing source policy, inbound, DHCP or ordinary DNS capture | Unknown |

Local destinations are outside this sampler. Service exceptions may still
select another outbound. Policy alone never verifies a route. A UDP match
requires explicit UDP evidence for that client, destination and port.
An incoming flow or a managed UDP drop cannot acquire an exit from a nearby
TCP fallback. These rules change no forwarding state.

The independent device hooks cover forwarded traffic and ordinary TCP
REDIRECT. Selected traffic accepted locally by TPROXY can bypass those
hooks. When a selected source appears, `traffic-facts` emits one
`selected_client_counter_scope` warning in `collector_metrics.warnings`.
It flags a measurement boundary without changing how intervals are counted.

A separate `lan_flow_counter_scope` warning covers ordinary and selected
clients. After deduplication, compare the sum of detail flow bytes for
each client address with the sum of its distinct LAN counter intervals
containing those observations. The interval includes its end and excludes
its start. A strict excess triggers one report warning. Missing intervals
do not represent zero traffic. Accelerated forwarding, locally intercepted
traffic and different sampling boundaries can all cause differences.
The warning cannot establish a cause. It preserves the measurement roles,
route split, unknown bytes and both independent totals.
Do not combine flow volume with device totals or infer a verified
exit from a nonzero device counter. Compare both measurement paths over
the same time range before drawing conclusions about a selected device.

Fields 1–20 remain compatible. Optional fields 21–25 hold the witnessed
start, name or candidate digest, evidence source, observation time and
stream key. Rows without a name still carry their bytes. The counter
baseline retains idle connections. At most 2,400 measured groups per poll
are published. Rank larger increments first when either limit is reached.
Keep policy lookups to 1,200 distinct addresses per poll. Additional
destinations keep their measured volume with route `Unknown` and basis
`lookup_limit`. This avoids doubling the per-poll work for the policy sets.
The 50,000-row and 12 MiB retention limits still apply. At the maximum
rate the row budget covers 20 full polls, possibly fewer by byte size.
Monitor export size, elapsed time, memory and full import cadence.
Inspect `input_capped`, `dropped_groups` and
`dropped_bytes`. The latter cannot measure an unread input row.

If conntrack contains more than the input limit (6,000 rows by default),
the sampler sets `input_capped=1`, records `partial` with reason
`input_capped` and publishes no flow rows. A private RAM marker survives
intermediate skips. The next complete read replaces the baseline, discards
the obsolete event batch and clears the marker. Only the following read
can publish deltas. Both missing intervals are gaps in flow detail. Device
counters collected independently keep their own totals.

#### Name evidence in private RAM

After a successful poll, the scheduler starts the optional event and
metadata readers only with at least 128 MiB available and one- and
five-minute load averages at most six. Missing resource readings skip
the optional batch. The regular counter sampler retains its own limits
and continues on schedule. A skip can leave subsequent flows without
a witnessed start.

The same job can start two low-priority metadata readers. Both install a
kernel filter **before** binding to the LAN. They do not write packets,
visit URLs, request bodies, TLS keys or persistent per-connection logs.
There is no listener on a network port. No command changes forwarding,
resolver selection or proxy configuration.

- `lan-dns-answers.py` observes IPv4 UDP questions sent to the router or
  directly to a public unicast resolver and replies returning on the LAN.
  Match the outgoing reply to the original DHCP client, LAN query MAC,
  client port, resolver address, transaction ID and IN A question within
  ten seconds. Concurrent queries to different resolvers remain separate.
  Private non-router resolvers, unsolicited replies and DNS inside an
  encrypted tunnel produce no records here. Follow compressed CNAME records to the
  terminal A response. Use the shortest TTL in the chain, capped at 600
  seconds. A zero or expired TTL vetoes a duplicate log row within one
  second. Support both absolute lease expiry and firmware that records
  lease duration. Recheck client ownership at the end of each batch.
  The reader bounds the input and rejects incomplete batches.
- `lan-flow-hosts.py` reads only a visible TLS server name in a matching
  ClientHello prefix or a host linked by a single LAN proxy log ID to
  the original tuple. Accept the ordinary TCP redirect and the selected
  TCP/UDP TPROXY inlet. Require matching inlet, transport, destination
  port and connection ID within one process lifetime. UDP requires an
  explicit packet connection at every step. Ignore a rewritten selected DNS
  destination and reject reused IDs. Skip ECH markers, ambiguous fragments and malformed
  names. A fully parsed name before a large, length-checked key share
  can survive segmentation only when the key share is the final extension.
  A host can describe a shared front end.
- The optional `lan-quic-initial.py` helper reads public handshake metadata
  in a client QUIC v1 or v2 Initial using the router's existing OpenSSL 3
  library. On any nonzero UDP port require a 1,200–4,096 byte payload,
  the version-specific Initial type, header protection and a valid tag.
  Keep the original ports throughout. Allow a variable QUIC bit and skip
  bounded ACK, ACK_ECN, PING and PADDING frames. Reject invalid ranges
  or unsupported frames before reading the ClientHello. Match
  CRYPTO fragments by endpoint tuple, version and both connection IDs.
  Buffer up to eight fragments in 4 KiB per handshake for at most 64
  incomplete handshakes. Expire after three seconds. Only a complete
  ClientHello without gaps or conflicting overlaps can provide a name.
  No session key, browser certificate, plaintext traffic history or
  external service is involved.
  Missing library support disables this branch. Packet loss or more than
  12,000 handshake packets discards the packet batch. A separate bounded
  LAN proxy log may still provide names.
- `lan-flow-events.py` joins at connection creation, before grouping.
  A host requires the exact client, remote, ports, protocol and creation
  time within three seconds. DNS requires a same-client address answer
  up to ten minutes before the start. A witness first observed afterwards
  cannot establish the original DNS identity. A log arriving late with
  a valid earlier timestamp can label subsequent increments only.
- An uninterrupted ID can retain its original proof across DNS eviction.
  Legacy start-only hints expire after one hour. A missing handoff, counter
  reset or ID change breaks continuity. A hostname conflict
  stays unknown. Shared DNS sets with two to 32 names carry a digest of
  the whole set. An incomplete replay cannot select a surviving name.

Only the shell sampler publishes flow history. The name readers supply no
volume. Gaps are possible for hardware offload, unsupported clients, cached
or encrypted DNS, direct IP use, encrypted names, unsupported protocols,
limits and the time between listeners. Measure the effect using the
[traffic release checks](../../../docs/traffic-quality.md).

#### Operating and reverting the observers

Run the accounting, DNS and collection groups before installing the readers.
Install the helper scripts before the sampler and cron entry. Check one
baseline and consecutive five-minute samples. Require healthy RAM and source
status, no input or output clipping, consistent direction and route totals,
then verify the Console full import. Its normal interval starts 15 minutes
after the last completed run. The separate six-hour rollup is unchanged.

Create `hosts.disabled` in the private LAN flow directory to prevent both
metadata readers from starting next cycle. `events.disabled` stops new
event and metadata jobs and suppresses event handoff. Both switches clear
on reboot. For rollback restore the previous cron and sampler from Git,
then retire the new readers after their bounded observation finishes.
Keep counters and stored history intact. Follow the separate accounting
owner rollback above if that owner also changed.

### Internet and local network counters

![WAN, local forwarding and client activity](../../../docs/assets/diagrams/ghostroute-network-boundary-en.png)

Use `traffic-summary --json today` for current measurements and
`TRAFFIC_REPORT_SKIP_REFRESH=1 traffic-daily-report --json yesterday`
for a saved day. The additive `network_boundary` object has two independent
readings. Each gives `status`, `from`, `to` and `total_bytes`.

| Reading | Observation | Interpretation |
| --- | --- | --- |
| `internet` | `wan0` receive and transmit deltas | `rx_bytes` + `tx_bytes` on the configured provider link. Includes router services, tunnels and each actual crossing. The provider may meter a different layer. |
| `local` | IPv4 FORWARD from `br0` back to `br0` | Count each forwarded packet once under its source rule. A reply is a separate packet. |
| Client route split | Device and profile volumes in `traffic-facts` v3 | Shows client activity. Redirected payload can overlap the WAN tunnel. Unresolved routes stay unknown. |

Wi-Fi and bridge totals also include Internet transfers. Never subtract
those counters from WAN or assign a difference to applications. A direct
transfer inside an access point or switch, hardware bypass, IPv6 LAN traffic,
an untracked sender or a connection terminating on the router can escape the
local measurement. See [Linux bridge forwarding](https://docs.kernel.org/networking/bridge.html)
and [interface statistics](https://docs.kernel.org/networking/statistics.html).
A zero means no increment at that measurement point. The current implementation
assumes a single provider link and one home bridge. Revalidate those roles
before using these labels on a different topology.

Only `lan-traffic-accounting-refresh` installs the two local matches.
The source-side RETURN rules precede the general device rules in
`RC_LAN_BYTES_OUT`. A leading inbound RETURN in `RC_LAN_BYTES_IN` prevents
the receiver from counting the same packet as other traffic. RETURN resumes
the calling chain and makes no routing decision. A busy table is not proof
of a missing rule. The read-only snapshot checks hook identity, order and
uniqueness before appending the cumulative source bytes as field 11
(field 12 after timestamping). Older rows and unverified rules lack this
field. The first six device counters still feed the same machine facts.
No new sampler, disk file or write schedule is required.

Compare adjacent readings by source in the selected window. A missing
baseline gives `unavailable` and null bytes. The old numeric `totals.wan_bytes`
retains its zero fallback for compatibility. A reset, conflicting reading or
partial time window invalidates the affected span. Other usable spans give
`partial`. `observed` refers only to the monitored counters. On roll-out
wait for a saved baseline and a later sample. No past LAN totals are inferred.
DNS, a public address and a UDP port alone cannot establish WAN traversal.
The connection readers exclude known LAN pairs and hairpin DNAT where
the reply source is another known client. A redirect to a router proxy
remains eligible for client detail.

**Acceptance and rollback.** Run `tests/run-traffic.sh --collection` with
the offline fixtures first. During an authorized rollout verify both
accounting hooks, the first source rules and the inbound guard. Use separate
controlled transfers between two local clients and from a client to the
Internet. Compare with idle background and check directional deltas. A local
copy should not drive WAN usage. If hardware switches the copy directly,
record limited visibility and leave acceleration enabled. Check a proxy
transfer separately. Do not equate its client bytes with encrypted wire bytes.
For rollback, run the new owner with `--rollback-lan-forward` and restore the
previous Git revision of the owner before the next refresh. Check that the
previous counters survived. The independent `--legacy-out` switch controls
redirect accounting only.

### `cron-traffic-snapshot`

The six-hour job refreshes accounting rules and starts the router rollup in
the background using the last completed LAN sample. It also saves these snapshots.

- interface counters: `wan0`, `br0`, radios, and other active non-Channel-A interfaces
- LAN per-device mangle counters:
  `RC_LAN_REALITY_OUT/IN`, `RC_LAN_BYTES_OUT/IN`
- Mobile Home Reality mangle counters:
  `RC_MOBILE_REALITY_IN/OUT`
- `tailscale status --json`

The job uses `/opt/var/log/router_configuration` only if the resolved log
directory is writable on a read-write ext2/3/4 mount. Package-manager
availability is independent of the volume. The snapshot and daily close
skip writes when the check fails. Historical exports can still read the
old JFFS location. Never resume writing there during a USB outage.
The [storage mode](../../../docs/router-runtime-map.md#storage-ownership-and-operating-modes)
determines whether those histories survive reboot.

### `cron-traffic-daily-close`

When the executable is installed, the supervisor schedules `TrafficDailyClose`
at 23:55 router time. It invokes the counter snapshot job once more, including
its LAN rollup, and saves a separate private snapshot of leases and conntrack
under `daily/` in the same state directory. The five-minute readers do not
run again. The LAN sampler and evidence exporter never use the daily file to
rebuild their window.

### DNS forensics

`domain-auto-add.sh` stores hourly DNS-interest snapshots independently of
the five-minute DNS window. It selects `/opt/var/log/router_configuration/dns-forensics/`
when `/opt/bin/opkg` is executable and `/jffs/addons/router_configuration/dns-forensics/`
otherwise. In temporary recovery the first path is on the volatile log mount.

DNS forensics show interest, not bytes.

---

## Reading Traffic Reports

`traffic-report` combines:

- interface deltas
- per-device mangle counter deltas
- Home Reality encrypted tunnel byte deltas
- Home Reality connection attribution from `sing-box.log`
- Tailscale peer deltas
- current conntrack snapshot

`traffic-report [period]` is the main human-facing report. Supported periods are
`today`, `yesterday`, `week`, `month`, and a specific `YYYY-MM-DD`. Use
`traffic-report check` for a short live A/B/C check that tails only the latest
sing-box log lines instead of building the full daily analytics report.

Canonical sections:

- `EXIT SUMMARY` — physical WAN total, user-facing client observed total, and
  how that observed traffic splits into VPS vs home Russian direct.
- `PATH MATRIX` — source, first hop, router decision, exit and what the final
  site sees.
- `CHANNEL C STATUS` — explicit C1 split: working C1-Shadowrocket / 1-SR on
  `:<channel-c-shadowrocket-public-port>` versus server-ready but client-blocked C1-sing-box/native Naive on
  `:443`.
- `MANAGED CATALOG` — active `STEALTH_DOMAINS`/static route coverage and how
  much traffic used the managed path.
- `USERS / APPS BY CHANNEL` — compact user-facing rollup that links local
  labels/profiles to channels and app families. LAN/Wi-Fi rows use exact
  device bytes plus DNS-interest app families; Channel A rows use estimated
  per-user/per-app bytes from Home Reality ingress connection share; Channel
  B/C rows show user/profile and app connection attribution until byte
  attribution exists for those lanes.
- `LAN/WI-FI DEVICES` — per-device bytes via VPS vs home Russian direct.
- `HOME REALITY INGRESS CLIENTS` — Channel A/Home Reality client/profile
  connection split plus ingress bytes. The client can be on LTE or Wi-Fi; the
  common signal is TCP/<home-reality-port> into the home Reality inbound.
- `SITES / DESTINATIONS` — current-day top Channel A/Home Reality destinations
  with estimated traffic, percentage of ingress usage, app/family labels, and
  separate popularity blocks for VPS vs home Russian direct. The same section
  also shows Channel B/C destination connection split when those lanes have
  traffic, but B/C per-destination byte attribution is not implemented yet.
- `ROUTING MISTAKES / CHECKS` — heuristic warnings for likely wrong routing,
  such as RU/direct-looking destinations via VPS, managed destinations going
  direct, direct DNS-like mobile destinations, unresolved mobile flows, or
  RU-looking domains in the managed catalog.

For current-day reports it combines:

- live interface deltas;
- LAN/Wi-Fi byte counters;
- Home Reality byte counters;
- Home Reality destination attribution from `sing-box.log`;
- routing mistake heuristics.

For yesterday, a specific date, week or month it uses the saved snapshot backend
(`traffic-daily-report`) and keeps the same high-level section names where the
data exists.

The saved snapshot backend builds period deltas from:

- `interface-counters.tsv` for WAN/LAN bridge/Wi-Fi totals
- `lan-device-counters.tsv` for LAN `Reality` / direct `WAN` / `Other`
- `mobile-reality-counters.tsv` for Home Reality upload/download bytes

By default `traffic-daily-report` requests a fresh `cron-traffic-snapshot`
before reading these histories. That job also performs accounting maintenance.
Set `TRAFFIC_REPORT_SKIP_REFRESH=1` to read saved snapshots without triggering
the job. These period totals do not depend on the LAN detail TSV.

Important interpretation:

- REDIRECT `:<lan-redirect-port>` counters and sing-box logs are the primary matched LAN egress signal.
- `Via Reality` counts redirected LAN TCP requests in mangle INPUT and
  listener replies in OUTPUT. The first-packet fallback on older firmware
  can undercount uploads. See [LAN accounting maintenance](#lan-accounting-maintenance).
- `Direct WAN` is counted by per-device `FORWARD ... -o/-i wan0` rules.
- Per-device LAN byte accounting is best-effort and based on router-side counters, not app telemetry.
- `lan-flow-facts-snapshot` is a read-only observer with lock, max-row/fact and
  load guards. The explicit accounting-maintenance owner provisions
  `nf_conntrack_acct` and saves its previous value. The observer reports a disabled
  counter instead of enabling it. The legacy `lan-flow-facts-rollback` command
  changes that kernel switch and cannot recover a lost evidence window.
- [`TrafficEvidence`](#cron-traffic-evidence) polls flow, DNS and route evidence
  every five minutes. DNS rows retain parsed source timestamps when available.
- Each active poll publishes one batch to the [bounded RAM window](../README.md#lan-detail-in-ram)
  at `/tmp/ghostroute-lan-flow/lan-flow-facts.tsv`. The limit is 50,000 rows
  or 12 MiB, whichever comes first. The evidence exporter and the current-day
  operator report read this window. After boot the first observation establishes
  a baseline. Until another sample records a delta, the rollup job reports
  `missing_source` and leaves existing layers intact. Never fall back to the
  retired disk TSV. Counter histories and published layers normally survive
  on writable USB. In temporary read-only recovery they share the volatile
  `/opt/var/log` mount.
- `HOME REALITY INGRESS CLIENTS` combines two signals:
  - byte totals from router-side TCP/<home-reality-port> counters
    (`RC_MOBILE_REALITY_IN/OUT`)
  - connection attribution from `sing-box.log`: client profile names,
    `reality-out` vs `direct-out`, EOF/error count and top destinations
- Home Reality byte counters are measured at the encrypted Home Reality
  ingress. They show how much traffic came through TCP/<home-reality-port>, whether the
  client was on LTE or Wi-Fi.
- Per-profile and per-destination VPS/direct byte splits are estimated from the
  `sing-box.log` connection split until sing-box exposes exact per-outbound
  byte attribution. The report marks these columns as `est.`.
- Per-profile ingress source bytes are attributed by remote source IP observed in
  `sing-box.log`. If several profiles share one carrier NAT IP during the same
  window, the report uses a combined source label.
- `SITES / DESTINATIONS` separates popularity into:
  - overall Home Reality ingress destinations;
  - destinations that exited through VPS, where final sites see the
    VPS exit IP;
  - destinations that exited through home Russian direct, where final sites see
    the home Russian IP.
- `router-health-report` includes the Home Reality ingress summary in the common
  `Traffic Snapshot` block.
- Home Reality ingress clients are not LAN devices; use `HOME REALITY INGRESS CLIENTS` for
  profile activity and `LAN/WI-FI DEVICES` for home Wi-Fi/LAN devices.
- `ROUTING MISTAKES / CHECKS` is heuristic. A warning means "review catalog or
  no-vpn rules", not automatic proof of breakage.

---

## Example: Current-Day Report

Command:

```bash
REPORT_REDACT_NAMES=0 ./modules/traffic-observatory/bin/traffic-report today
```

Typical summary:

```text
=== 1. EXIT SUMMARY ===
WAN total:               13.78 GiB  (physical router/ISP traffic)
LAN/Wi-Fi observed:      4.22 GiB   (reference: 30.6% of WAN)
Home Reality ingress:    5.32 GiB   (reference: 38.6% of WAN)
Client observed total:   9.54 GiB   (reference: 69.2% of WAN)
Via VPS:         8.07 GiB   (reference: 88.4% of observed)
Via home RU direct:      1.05 GiB   (reference: 11.5% of observed)
Other/unresolved:        0 B        (reference: 0.0% of observed)
Interface counters:      Wi-Fi 4.88 GiB / LAN bridge 4.70 GiB
```

How to read this:

- `WAN total` is the physical ISP-facing counter. It is the correct answer to
  “how much crossed the router's WAN interface?”.
- The GiB/MiB values are the main story. Percentages are only reference context.
- `Client observed total` is the correct base for “how much user traffic did
  the GhostRoute accounting observe?”.
- The client and WAN views have independent time coverage. Inspect
  `network_boundary.local` separately for observed local forwarding.
- `Via VPS` combines exact LAN/Wi-Fi managed bytes plus estimated Home
  Reality ingress bytes that went through `reality-out`.
- `Via home RU direct` combines exact LAN/Wi-Fi direct bytes plus estimated Home
  Reality ingress bytes that went through `direct-out`.
- `Via VPS + Via home RU direct + Other/unresolved` should equal
  `Client observed total` within rounding.
- `Home Reality ingress` is all encrypted TCP/<home-reality-port> traffic that entered the
  router. The client may be on LTE or Wi-Fi.
- `WAN total` can be larger than `Client observed total` because Home Reality
  ingress uses WAN for both the inbound leg and the outbound leg.

Path matrix:

```text
Source      First hop                 Router             Exit                      Site sees
Wi-Fi/LAN   device -> router          REDIRECT :<lan-redirect-port>    VLESS+Reality -> VPS   VPS exit IP
Wi-Fi/LAN   device -> router          no redirect        Home WAN direct           Home Russian IP
HR client   LTE/Wi-Fi -> home :<home-reality-port>  reality-in         VLESS+Reality -> VPS   VPS exit IP
HR client   LTE/Wi-Fi -> home :<home-reality-port>  reality-in         Home WAN direct           Home Russian IP
```

This is the core mental model:

- managed path -> final site sees VPS exit IP;
- direct path -> final site sees home Russian IP;
- first-hop network for Home Reality ingress sees only the home IP on TCP/<home-reality-port>.

---

## Example: Devices

LAN/Wi-Fi devices:

```text
=== 4. LAN/WI-FI DEVICES ===
Device                         VPS       RU direct   VPS share
lan-host-02 (iPad)             1.80 GiB     10.9 MiB    99.4%
lan-host-10 (MacBook)          601.5 MiB    31.6 MiB    95.0%
lan-host-06 (Windows laptop)   64.6 MiB     10.5 MiB    86.0%
```

Interpretation:

- Redacted reports keep stable `lan-host-XX` names and may append a device type
  from `secrets/device-metadata.local.tsv`, for example `(iPhone)` or
  `(Windows laptop)`.
- `VPS` means this device matched `STEALTH_DOMAINS`/`VPN_STATIC_NETS` and was
  redirected into sing-box `:<lan-redirect-port>`.
- `RU direct` means traffic from that device left through normal home WAN.
  The destination sees the home Russian IP. This is not synonymous with
  "Russian sites only": it can include Russian services, ordinary foreign sites
  that are not in `STEALTH_DOMAINS`, Apple/CDN/API/background traffic, and
  resolver-like infrastructure.
- `VPS share` shows how much of the measured device traffic used the managed
  route.

Home Reality ingress clients:

```text
=== 5. HOME REALITY INGRESS CLIENTS ===
Ingress byte total:      5.22 GiB
Ingress via VPS est.:    4.27 GiB  (sites see VPS exit IP)
Ingress RU direct est.:  972.5 MiB (sites see home Russian IP)

Client/profile       Conn    VPS    Direct   VPS est.    RU est.
iphone-2             3177    3055   122      2.67 GiB    109.1 MiB
iphone-4             1575    1138   437      1018.1 MiB  391.0 MiB

Ingress source          Total       Upload     Download     VPS est.     RU est.  VPS share
mobile-client-05        1.73 GiB    31.7 MiB   1.70 GiB     1.40 GiB     363 MiB     81.2%
```

Interpretation:

- `Client/profile` is the VLESS/Reality client identity from sing-box logs.
- `VPS est.` and `RU est.` are estimated from ingress bytes and connection
  split.
- `Ingress source` rows may show profile names or remote source labels. If a
  carrier NAT hides many sessions behind the same remote IP, the report may
  group them. Their `VPS est.`/`RU est.` split uses the exact profile split when
  the source maps to a known profile; otherwise it uses the overall ingress
  split as a best-effort estimate.

---

## Example: Popular Sites And Apps

The current-day report includes destination-level popularity for Channel A/Home
Reality ingress:

```text
=== 6. SITES / DESTINATIONS ===
Top Home Reality / Channel A ingress destinations overall:
App/family      Destination             Est. traffic  % ingress  Path
Google/YouTube  www.google.com          1.03 GiB      19.8%      VPS
Telegram        <example-managed-ip>          550.2 MiB     10.3%      VPS
Apple/iCloud    gs-loc.apple.com        357.0 MiB      6.7%      VPS
AWS/CDN         ...amazonaws.com         190.6 MiB      3.6%      Home RU direct
DNS/CDN         1.1.1.1                  119.9 MiB      2.2%      mostly Home RU direct
```

Then it splits the same data into two practical views:

```text
Popular via VPS:
App/family      Destination        Est. traffic  % ingress
Google/YouTube  www.google.com     1.03 GiB      19.8%
Telegram        <example-managed-ip>     550.2 MiB     10.3%

Popular via home RU direct:
App/family      Destination        Est. traffic  % ingress
AWS/CDN         ...amazonaws.com   190.6 MiB      3.6%
DNS/CDN         1.1.1.1            119.9 MiB      2.2%
RU services     api.ozon.ru         17.0 MiB      0.3%
```

Use this section to answer:

- what is popular on Channel A/Home Reality ingress;
- what actually used the VPS;
- what stayed in the Russian direct internet;
- whether a service family is unexpectedly heavy.

For LAN/Wi-Fi destinations, exact per-site byte attribution is not currently
available; use DNS forensics to see interest and LAN/Wi-Fi device counters to
see volume.

For Channel B/C, the current report shows destination-level connection split,
but not the same estimated byte table:

- Channel B shows ingress counters and `channel-b-relay-socks` VPS/direct
  connection split by destination. Its local SOCKS relay path does not yet
  provide per-destination byte attribution.
- Channel C is covered by `traffic-report check` and the Channel C status block.
  The current-day report also parses C1-SR/native inbound destinations by
  connection-id and splits them into VPS/direct/unresolved. C1 per-destination
  byte attribution is not implemented yet.

---

## Routing Mistakes And Review Signals

`ROUTING MISTAKES / CHECKS` is the safety section. It catches likely catalog
mistakes, not just transport failures.

Example healthy output:

```text
=== 7. ROUTING MISTAKES / CHECKS ===
OK: no RU/direct-looking Home Reality destination via VPS found in today logs.
OK: no obvious managed Home Reality destination went direct.
REVIEW: Home Reality direct resolver-like destinations observed: 134 direct connections.
OK: Home Reality unresolved connections: 0.
OK: no obvious RU-looking domain in managed catalog.
```

Meaning:

- `RU/direct-looking ... via VPS`:
  a destination that looks Russian or normally direct went through the VPS path.
  Review `STEALTH_DOMAINS`, `VPN_STATIC_NETS`, and auto-add history.
- `managed ... went direct`:
  something that looks like YouTube/Telegram/OpenAI/etc. escaped to home WAN.
  Review catalog coverage and sing-box rule-set sync.
- `resolver-like destinations observed`:
  traffic already inside Home Reality went to IPs such as `1.1.1.1` and then
  exited through home Russian direct. This is a review signal, not proof of
  LTE DNS leak.
- `unresolved connections`:
  sing-box saw inbound Home Reality connections but did not observe a final
  outbound decision in logs. Small transient values can be normal; persistent
  growth should be investigated.
- `RU-looking domain in managed catalog`:
  a Russian-looking domain is present in `STEALTH_DOMAINS`. This may be
  intentional, but it deserves review because final sites may see VPS.

---

## Period Reports

Closed periods use saved snapshots:

```bash
./modules/traffic-observatory/bin/traffic-report yesterday
./modules/traffic-observatory/bin/traffic-report week
./modules/traffic-observatory/bin/traffic-report month
```

Example:

```text
Period:                    yesterday
Nominal window:            2026-04-25T00:00:00+0300 -> 2026-04-26T00:00:00+0300
Interface samples:         2026-04-25T00:00:00+0300 -> 2026-04-25T23:55:00+0300
LAN/Wi-Fi samples:         2026-04-25T00:00:00+0300 -> 2026-04-25T23:55:00+0300
Home Reality samples:      2026-04-25T14:56:58+0300 -> 2026-04-25T23:55:00+0300

WAN total:                 73.02 GiB
LAN/Wi-Fi observed:        11.73 GiB
Home Reality ingress:      1.93 GiB
Local forwarded IPv4:     unavailable
Client observed total:     13.66 GiB
LAN/Wi-Fi via VPS:      11.38 GiB
LAN/Wi-Fi RU direct:       365.4 MiB
```

Important:

- day/week/month reports cover the available interface, LAN device and Home
  Reality counter intervals. Missing snapshots can leave gaps.
- they do not retain destination-level sing-box logs;
- use `today` for current destination popularity and routing mistake checks;
- use DNS forensics for historical “who queried what” questions.

---

## Recommended Commands

```bash
./verify.sh
./modules/ghostroute-health-monitor/bin/router-health-report
./modules/traffic-observatory/bin/traffic-report today
./modules/traffic-observatory/bin/traffic-report yesterday
./modules/traffic-observatory/bin/traffic-report week
./modules/traffic-observatory/bin/traffic-report month
./modules/dns-catalog-intelligence/bin/catalog-review-report
```

Save operational state:

```bash
./modules/ghostroute-health-monitor/bin/router-health-report --save
./modules/dns-catalog-intelligence/bin/catalog-review-report --save
```

These commands do not mutate routing runtime except the `--save` variants writing documentation/report artifacts.

---

## Live Router Checks For Reports

```sh
iptables -t nat -vnL PREROUTING | grep 'redir ports <lan-redirect-port>'
iptables-save -t mangle -c | grep RC_LAN_REALITY
iptables-save -t mangle -c | grep RC_MOBILE_REALITY
tail -100 /opt/var/log/sing-box.log | grep redirect-in
tail -500 /opt/var/log/sing-box.log | grep 'inbound/vless\[reality-in\]'
iptables-save -t mangle -c | grep RC_LAN_BYTES
```

Use these when report totals look surprising.

`live-events-report --json` emits millisecond ISO timestamps for every live
event. Native fractional seconds from source logs are preserved with
`ts_precision=millisecond`; second-only router logs receive deterministic
in-second ordering with `ts_precision=second_ordered`; timestamp-less local
activity lines use the collector timestamp with `ts_precision=collector_time`.
Console SQLite stores this value as text in `events.occurred_at` and
`route_decisions.occurred_at`, so no schema migration is required for
millisecond display.

---

## LLM-Safe Reporting

Reports redact sensitive identifiers by default. Keep it that way when sharing output.

Do not paste:

- raw VLESS URIs
- QR payloads
- vault secrets
- real endpoints if not needed
- unredacted peer names unless explicitly local/trusted

For trusted local inspection:

```bash
REPORT_REDACT_NAMES=0 ./modules/traffic-observatory/bin/traffic-report
REPORT_REDACT_NAMES=0 ./modules/traffic-observatory/bin/traffic-daily-report today
REPORT_REDACT_NAMES=0 ./modules/traffic-observatory/bin/traffic-daily-report yesterday
```

Do not commit unredacted output.
