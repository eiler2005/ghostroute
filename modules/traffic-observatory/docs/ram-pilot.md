# Continuous traffic pilot in RAM

The pilot runs on the router as a separate experiment. It does not update
Console, the production v3 evidence files, traffic rules, resolvers or
service supervisors. A failure only stops this observer. It has no boot
hook, scheduler entry, upload job or automatic recovery loop. The running
firmware and the Entware interpreter must stay accessible. Keeping working
data in RAM does not make removing a mounted drive safe.

Before retiring the pilot, follow the [day review and release plan](../../../docs/traffic-pilot-acceptance.md).
Measure the [USB write budget](usb-write-budget.md) independently of RAM reports.

## Data path

1. A single process subscribes to connection creation and destruction,
   reads complete IPv4 snapshots every minute and handles filtered DNS
   packets and visible opening handshakes between snapshots. A connection
   key contains both addresses, both ports, transport and the kernel ID.
   Require a stable, unique lease and match the original client MAC for
   paired DNS queries and visible handshakes.
2. Take upload and download together from each [conntrack record](https://docs.kernel.org/netlink/specs/conntrack.html).
   Use the difference from the preceding counters, or count from zero for
   a witnessed new connection. A pre-existing connection starts with a
   baseline. A final event can include the last snapshot so only its
   outstanding difference contributes. Discard resets, conflicting final
   counters and ambiguous ownership. The design borrows polling and
   destruction events from [nlbwmon](https://github.com/jow-/nlbwmon).
   GhostRoute only reads counters. Zeroing them would affect other readers.
3. Pair supported IPv4 DNS questions and answers using the resolver, client,
   socket ports, transaction ID and question, following the matching
   criteria in [RFC 5452 section 9.1](https://www.rfc-editor.org/rfc/rfc5452.html#section-9.1).
   Respect the shortest observed lifetime in the validated answer chain.
   [Zero TTL](https://www.rfc-editor.org/rfc/rfc1035.html#section-3.2.1)
   prohibits reuse. A single live name at creation can stay attached to
   the same connection. No historical reassignment or IP-only lookup.
4. A visible [TLS server name](https://www.rfc-editor.org/rfc/rfc6066.html#section-3)
   or [QUIC Initial](https://www.rfc-editor.org/rfc/rfc9001.html#section-5.2)
   can supply a missing name or disambiguate a live set within three
   seconds of creation. An incompatible name invalidates the association.
   Encrypted names, incomplete observations and shared addresses can remain
   unknown. When a handshake source fails, stop using its bindings.
   The [first QUIC datagram](https://www.rfc-editor.org/rfc/rfc9000.html#section-7)
   can carry the ClientHello. Linux can queue it on the
   [packet socket](https://man7.org/linux/man-pages/man7/packet.7.html)
   before conntrack announces creation. Accept this order only for a
   validated QUIC name and a single new generation in the same 100 ms
   read batch. Reject earlier batches, closed or reused tuples, lease
   changes and contradictory names. TCP still requires a prior opening.
5. The local operator CLI generates a bounded domain table from the JS
   pilot catalog. The router classifies names in memory. A stable ASUS
   label alone is a hint. An independent recognized nDPI service can
   identify an application without a hostname. A disagreement receives no
   application credit. Protocol-only detections and unknowns stay separate.
6. Read [WAN interface counters](https://docs.kernel.org/networking/statistics.html)
   separately. The client denominator covers eligible leased IPv4 connections
   to public destinations. It omits unobserved, local and unsupported traffic.
   It can include a connection terminated by a proxy. The WAN interface
   also carries router-originated and inbound sessions. Never sum these
   sources, normalize one to the other, or infer that all unmatched WAN
   bytes were local, lost or UDP.

### Reading the two measurement points

For a direct UDP connection the translated reply tuple can be checked on
the provider link. A [transparent proxy](https://docs.kernel.org/networking/tproxy.html)
can deliver the original UDP datagram locally without rewriting its
destination. Its outbound tunnel has a separate connection identity.
An unchanged reply tuple and a rising proxy rule counter support a path
hypothesis for a group of clients. Neither proves which application or
destination received an individual byte. Keep those flows in the client
denominator and leave the direct WAN check unresolved.

For a large disagreement, compare simultaneous deltas for the WAN,
device counters, surviving connections and the Flow Cache overlap. Keep
directions separate and watch for resets. Traffic relayed from outside
the home can cross WAN twice. Hardware acceleration can also affect
[firmware accounting](https://www.snbforums.com/threads/traffic-monitor-unusual-spike.97460/).
Do not infer the cause or completeness from one ratio. Validate with a
known transfer and the [network boundary checks](traffic-observability.md#internet-and-local-network-counters).

### Selected LAN devices and full proxying

The [source monitor](../router/lan-ram-policy.py) reads the active
`GR_A_FULL_VPS` IPv4 set once per boundary. It applies to every current
member of the [selected LAN policy](../../../docs/channel-a-selected-full-vps.md).
No device name, static target list or client credential is needed.
Selection is a policy for TCP and UDP. The ingress remains LAN, even
when the outbound connection uses a tunnel. Never transfer this volume
to a remote profile or add the outer tunnel bytes to the client ledger.

| View | Rule for one measured increment |
|---|---|
| Client | Stable validated lease, tagged only within this run. Local, hairpin and router destinations stay outside the public ledger |
| Source policy | Same selection at both boundaries. Count once in `full_vps` or `standard`. Put changes and failed reads in `policy_unknown`. Standard includes ordinary split routing |
| Observed path | Keep the original three-way public path partition below. A selected connection can still be `public_unconfirmed` |
| Proxy reception | `full_vps_proxy` is a subset of selected bytes on generations with a matched inbound opening. This establishes reception only |
| Name and app | The existing DNS, TLS, QUIC and application rules apply independently to both groups |

Set reads time out after one second. A missing, malformed or oversized
set (over 1024 entries) cannot establish a policy. Boundary sampling
cannot see a policy change reversed between two samples. Review
`sensors.policy_unavailable` and bytes in `policy_unknown`. The older
`bytes.selected` still measures sampling for UDP probes.

Read only complete appended lines from the existing proxy log, at most
256 KiB per minute. Start at its end. Skip rotations, detected rewrites,
limits and unavailable inputs. Never enable extra logging. Require the
selected inbound, one paired log ID, both addresses and ports, transport,
a unique witnessed opening within one second at log resolution, and a
stable client and policy. Exclude DNS overrides, ambiguous reuse and
pre-existing connections. Carry confirmation only on the same live
kernel ID with continuous counters. Keep at most 4096 candidate openings
per interval. Pressure or overflow skips new matches. Inspect `proxy_log`
for skipped windows and matched openings. Neither proxy IDs nor log lines
appear in reports.

For each hour and the run, compare `full_vps_named` with the sum of
`full_vps_dns`, `full_vps_tls` and `full_vps_quic`. Divide
`full_vps_app_named` by `full_vps_named` and `full_vps_app` by
`full_vps`. A zero denominator has no percentage. Compare anonymous
client subtotals in `diagnostics.clients`. The separate
`full_vps_dns_packets` counters describe filtered UDP queries and
replies for members at the beginning of each interval. A paired A reply
can contain several addresses. Only validated associations receive bytes.
Do not treat these packet counts as the number of visited sites.

Observe traffic on the LAN before encapsulation. A visible [QUIC
Initial](https://www.rfc-editor.org/rfc/rfc9001.html#section-7) can provide
a name independently of plaintext DNS. [Encrypted DNS](https://www.rfc-editor.org/rfc/rfc8484.html)
and [encrypted ClientHello](https://www.rfc-editor.org/rfc/rfc9849.html)
limit visibility. Leave unresolved bytes in the denominator. No UDP
blocking, alternate resolver, TLS interception or client migration is
part of this experiment.

### Separating a night-time spike

The [pilot boundary](../router/lan-ram-scope.py) inspects the original
and reply [conntrack tuples](https://docs.kernel.org/netlink/specs/conntrack.html)
on both events and dumps. Require a consistent generation and a stable
unique lease for each increment. A change to the set of interface addresses
requires a fresh baseline. The production selector keeps its previous
behavior. No bridge hooks or acceleration settings change.

| Counter in `diagnostics.total` and `diagnostics.hours` | What it establishes |
|---|---|
| `peer` | Client to a lease or another on-link unicast address |
| `router` | Original destination is an address on the router |
| `hairpin` | Public destination, translated reply source on the LAN, including a static peer |
| `nonpublic`, `path_conflict` | Other special-use destinations or inconsistent observations. Keep outside the public scope |
| `wan_nat` | Public peer remains the reply source and the return address matches the WAN interface |
| `redirect` | Reply source changed to a router address. A proxy may have accepted the client connection |
| `public_unconfirmed` | Other eligible public destinations without that NAT evidence |

Only the last three rows sum to `bytes.measured`. Compare with independent
`wan_rx` and `wan_tx` readings. WAN address translation alone cannot prove
provider transit. The router's own services, inbound sessions and proxy
connections may use WAN without a corresponding lease. Never subtract
client bytes to estimate a specific category. A transfer inside a repeater,
access point or [Linux bridge](https://docs.kernel.org/networking/bridge.html)
can bypass IPv4 conntrack. Zero observed local bytes cannot prove an idle LAN.

For unnamed TCP each of these partitions must sum to `bytes.unnamed_tcp`.
Absent counters are zero on a valid sample.

- Path uses `tcp_wan_nat`, `tcp_redirect` and `tcp_public_unconfirmed`.
- Evidence uses `tcp_no_open` (no witnessed start on this baseline),
  `tcp_no_name` (opening observed, no accepted name), `tcp_ambiguous_dns`
  (multiple live candidates), `tcp_conflict` (contradictory host) and
  `tcp_observer_off` (observer unavailable at birth or binding lost).
  `tcp_dns_capacity` identifies suppressed bindings under DNS pressure.
  Check `tcp_down` and `tcp_up` separately. The diagnosis follows the
  connection ID and is discarded on reset or ownership change.

`diagnostics.clients` contains the first 32 active client tags and an
`other` bucket. `tcp_leaders` shows up to two clients with the most
unnamed TCP bytes per hour, including path and reason. Each tag uses
keyed BLAKE2s over a validated lease MAC. Its random key is private to
one run in tmpfs. To verify a known device while the directory still
exists, pipe one approved MAC from a private file to
`modules/traffic-observatory/bin/traffic-udp-pilot ram-client` on the
operator machine. The command prints only the tag. A lease identifies
the observed network endpoint. A repeater can hide clients and a private
MAC can rotate. Avoid device guesses based on timing or a vendor alone.

## Memory and fault isolation

The DNS index allows 32 candidate names per client and remote address,
with 16,000 slots overall. A local overflow replaces the candidate set
with a block until the latest candidate expiry. Repeated answers extend
that block. If no slot remains for a new pair, pause new bindings globally
through the expiry of omitted answers. Resume at a clean minute boundary.
Count suppressed answers in `dns_suppressed.peer` and `.global`. Keep valid
existing flow identities and account for unnamed bytes. A dropped capture
or an incomplete counter dump still invalidates the interval.

Use a private directory on [tmpfs](https://docs.kernel.org/filesystems/tmpfs.html)
with swap disabled and Python bytecode and core dumps disabled. No packet
file, DNS journal, lease list, endpoint list or app-to-device history is
written. The only ongoing publication is a bounded aggregate replaced
atomically each minute, containing the latest interval, hourly buckets and
totals. The aggregate including diagnostics is capped at 64 KiB. A separate
32-byte key is created once in the same private directory. The
operator report reads that aggregate over authenticated SSH. Keep its
contents private. It disappears on reboot.

A [netlink overflow](https://man7.org/linux/man-pages/man7/netlink.7.html)
or incomplete required queue invalidates the current measurement. Discard
unconfirmed state, subscribe again and take a fresh baseline. Record the
gap. On recoverable errors wait two seconds, then four after a second
consecutive failure. A full valid minute resets this consecutive counter.
Three consecutive losses or eight across a run stop the pilot. Any gap
still blocks acceptance, including one recovered before the trial gate.
The time to collect 1440 windows can exceed a day. Never fill gaps from
later counters. This follows the requirement to
[resynchronize after netlink loss](https://man7.org/linux/man-pages/man7/netlink.7.html).
Check filtered socket drops using
[PACKET_STATISTICS](https://man7.org/linux/man-pages/man7/packet.7.html).
An absent final record or stale worker is never a successful sample.

`reader_errors` stores a timestamp, number of already accepted windows,
stage and allowlisted cause for each failed attempt. `reader_recoveries`
counts restarts that reached a complete minute. Never export arbitrary
exception text. An invalid scope or accounting step stops collection.
Keep the last completed summary for diagnosis and never merge trials.

### Optional handshake failures

The parent uses three [independently filtered packet sockets](https://docs.kernel.org/networking/filter.html)
for DNS, TCP ClientHello and supported QUIC Initial datagrams. Each is
created with protocol zero, filtered before binding, and checked for drops.
TCP and UDP have separate fragment state and a limit of 1200 filtered
packets each per 30 seconds. Neither spends the paired DNS allowance.
An optional failure discards only that transport's unpublished names,
fragments and handshake bindings. Established DNS evidence,
conntrack subscriptions, byte baselines and already published totals stay
in place. A failure of either required queue still invalidates the interval.

Stage at most 64 candidate Initial datagrams (at most 4124 bytes each) for
one 100 ms read batch in RAM. After checking kernel loss, check opening
eligibility before the expensive authenticated parse. Recheck eligibility
at binding. The budget remains 256 decode attempts per 30 seconds. An
absent, expired, ambiguous or closed opening cannot earn a name. Hitting a
staging, packet or decode limit is an explicit loss on that transport.
Do not treat a port or a matching header as authentication.

At a completed minute boundary with no probe running and at least 128 MiB
available, retry only this socket. Wait at least 30, 60 and 120 seconds
respectively after the most recent failure, with three attempts per
transport per run. A fresh socket receives nothing until the narrow filter is installed
and bound. Discard opening associations for three seconds after recovery,
then require fresh creation events. Never replay previous increments.
Exhaustion leaves attribution degraded while the mandatory reader continues
under its own health gates. A required queue restart always uses a new
baseline and counts as a gap.

- `tls_active` and `quic_enabled` describe the last observed sockets.
  `host_active` requires both. `quic_available` is decoder availability alone.
  Check worker status separately. `host_queue_bytes` sums the effective
  receive buffers of live handshake sockets when available.
- `host_losses` counts incidents. `host_errors` includes failed retry stages
  as well as incidents. Prefixes `tls_` and `quic_` identify the transport.
  Distinguish kernel drops, read and statistics errors,
  filter or bind failures, parser failures and packet budgets. Never publish
  exception details, tuples or names.
- `host_retries`, `host_recoveries`, `host_last_loss_at` and
  `host_last_recovery_at` track attempts and the latest event times in Unix
  seconds. `host_unavailable_s` measures time with a failed socket using
  the monotonic clock. Overlap counts once. `host_partial_windows` includes
  the recovery quarantine.
  A recovered run with any loss remains diagnostic only.
- `quic_stats` counts datagrams, not flow bytes. `candidates` is the number
  considered after a successful queue check. `outside_opening` counts
  ineligible candidates and `attempted` counts decode calls. `visible_name`
  counts parsed names before conflict checks. Attempts without a name can
  include partial handshakes. A failed batch may leave incomplete counts.

### Optional UDP probes

Once per five minutes the largest eligible UDP increments in the preceding
minute can nominate up to three connections for the [optional probes](udp-pilot.md).
The parent continues reading events. Only one short-lived child runs at a
time using [copy-on-write](https://man7.org/linux/man-pages/man2/fork.2.html).
No new packet processing starts for nDPI until the kernel filter has been
installed and privileges dropped. A sensor failure leaves the byte ledger
intact. A status of 'memory' means skipped. Check the sensor statuses
before interpreting target volume or missing labels.
The extended nDPI reader freezes its socket counters before releasing
the classifier. A rejected observation increments `ndpi_incomplete` and
one diagnostic counter for drops, the packet limit or a queue mismatch.
These reasons are subsets of the incomplete count. Older runs without
a reason cannot be reclassified.

These are operating limits chosen for this experiment.

| Condition | Action |
| --- | --- |
| Less than 128 MiB available before the pilot or a sensor | Decline startup or skip that sensor |
| Less than 96 MiB available | Stop work. Only the main receive loop can wait briefly for recovery |
| More than 48 MiB peak parent RSS | Stop |
| One- or five-minute load at least four | Suspend optional probes, firmware labels and new proxy matches. Resume after a full minute at or below three |
| One- or five-minute load above six | Stop active observation, subject to the short RAM-worker exception below. Only an already qualified day can resume as diagnostic data |
| Process CPU including children above 15% of a core for one window | Stop |
| Swap enabled, storage state or error counter changes, emergency DNS guard fails or control command cannot start | Stop immediately |
| DNS control lookup times out or exits unsuccessfully | Retry once after one second, stop on a second failure |
| Missing operator heartbeat for more than 90 seconds | Report stale while the process still exists |

The [load averages](https://man7.org/linux/man-pages/man5/proc_loadavg.5.html)
include runnable tasks and tasks in uninterruptible sleep. Inspect the
last six samples, peak and last six transitions under `load` in RAM.
Each sample includes the current stage, averages, and when available,
running and blocked tasks and the non-idle share from successive
[/proc/stat](https://man7.org/linux/man-pages/man5/proc_stat.5.html)
readings. Only idle ticks count as spare capacity. The stage shows
where the observer sampled load. It cannot identify its cause.

The running RAM worker may defer a stop for **less than 30 seconds**
when the one-minute reading is above six and below eight, the five-minute
reading is below four, available RAM is at least 128 MiB and non-idle
time is below 50%. Missing or invalid CPU evidence denies the exception.
Dropping to five or below resets this timer. `load.deferred_checks`
counts deferred checks. Startup and the standalone UDP worker retain
their original strict threshold. These limits are experimental choices.
The [overload strategy](https://sre.google/sre-book/handling-overload/)
cancels a running optional child and reaps it before resuming the main
loop. Check `sensors.*_pressure` alongside memory and loss counters.
All mandatory queue, CPU, RSS, DNS, storage and swap checks still apply.

After the clean 20-minute trial, a load stop closes every capture socket
and reaps the current child. It discards the partial interval and marks
`diagnostic_only`, increments `gaps` and records `cause=load`. While
`load.waiting` is true the worker has no active reader. It checks resources
every ten seconds and refreshes the heartbeat every thirty seconds. It
allows at most five minutes for a minute at or below three and at least
128 MiB of available RAM. Failure to recover or another hard guard stops
the run. Three consecutive interruptions or eight accumulated gaps also
stop it. A new session checks DNS, subscribes again and takes fresh
baselines. No paused bytes enter the ledger. `load.wait_s` counts waiting
time only. Compare elapsed and observed time for the complete loss.
Recovery can never turn a gap into a successful production gate.

The main loop checks resources every two seconds and DNS at five-minute
boundaries, including the trial decision. It drains events during those
queries and the retry delay. Both attempts use the same local resolver,
each with a five-second timeout. The delay and limits are local choices.
The [DNS retry guidance](https://www.rfc-editor.org/rfc/rfc9520.html#section-3.1)
applies to resolvers. The pilot only limits its own control command.
An operator stop, resource guard or loss of required evidence during the
wait still takes its normal path. The installer preflight remains strict.

`dns_control_checks` counts logical checks (289 on a complete uninterrupted
run including startup and completion). `dns_control_errors` counts failed
attempts by `timeout` or `exit`. `dns_control_recoveries` counts successful
second attempts. Review `dns_last_failure_at` and `dns_last_recovery_at`
against operator logs. A recovered probe alone does not establish client
DNS quality. A short pressure spike can stop the run between published
summaries. Inspect the reason and current health before another attempt.
The original selective UDP and lab storage guards are unchanged.

[MemAvailable](https://man7.org/linux/man-pages/man5/proc_meminfo.5.html)
estimates headroom. It can change during short bursts of other work.
With no child running and over three seconds before the next snapshot,
the receive loop can suspend processing for up to two seconds, checking
every quarter second. Resume only at 128 MiB or more. During the wait
the kernel queues stay bounded. Existing loss checks still reject
incomplete observations. Longer shortages, an unreadable estimate or
pressure during an active probe stop the run. `memory_pauses` counts
waits, `min_available_kib` includes the low samples and `active_min_kib`
records the minimum at checks that permitted work. These are local
operating limits. No swap or disk spill is used.

Only the separate RAM experiment can continue observing during explicitly
authorized [temporary recovery](../../recovery-verification/docs/usb-replacement.md#emergency-dns-mode-until-usb-replacement).
It requires the rescue log in tmpfs, its active rotator and an unchanged
filesystem error count. A read-only filesystem is never a spill target.
Leave the mount intact. After a memory stop, reduce the footprint of
inactive experiments before a fresh trial. Keep independent trial totals.

## Procedure

From the trusted checkout run `tests/run-traffic.sh --ram-pilot` and
`tests/run-traffic.sh --udp-pilot` plus the affected reader tests. Verify
DNS, normal browsing and protected channels before and after the pilot.
Use the same pinned ARM wheel directory as `traffic-lab-bundle`. The
optional operator SSH profile is described in the [UDP pilot](udp-pilot.md).

```sh
pilot=modules/traffic-observatory/bin/traffic-udp-pilot
"$pilot" ram-start "$WHEEL_DIR"
"$pilot" ram-report
"$pilot" ram-stop
```

Start, report and stop are independent actions. The installer checks the
manifest, private directory, other pilots, native classifier, WAN, leases,
socket filters and counter availability. Never overlap it with another
pilot. A stop request is cooperative. Check for the final stopped status
before reusing resources. A fresh start refuses to overwrite an existing
directory. A private operator may retain the final summary and retire the
stopped instance before a new trial.

The first 20 minutes are a health trial. Continue up to **24 hours total**
only with 20 windows, complete WAN readings, no gaps or missing counter
pairs including the initial baseline, measured bytes, DNS and creation
events, a working handshake socket and QUIC decoder at the decision,
CPU at most 10% of one core on average and sufficient memory.
A failed trial decision stops the run, including a reader error at the
boundary. Passing the trial permits observation only. Production requires
separate validation.

- `dns_pct` and `named_pct` divide respectively DNS-attributed bytes and all
  single-name bytes by measured client bytes. A matching TLS name does not
  add a second copy of the same DNS bytes.
- `unnamed_udp_pct` is the share of **all measured client bytes** carried
  by UDP without a name. `udp_named_pct` is the share of **UDP bytes only**
  with a name. Both include ordinary HTTPS over UDP. The `unknown` path
  counter concerns WAN visibility and gives no information about names.
  New reports split `bytes.unnamed_udp` into `unnamed_udp_443` and
  `unnamed_udp_other`. These are subsets. A port alone proves neither
  a protocol nor an application. `early_quic_matches` counts opening
  matches before later conflict checks, never bytes or distinct apps.
  Older summaries cannot reconstruct this split. Zero counters can be absent.
- `bytes.unnamed_udp_no_open` counts unnamed UDP increments for which no
  creation was witnessed on the current counter generation. It overlaps the
  port subsets. Subtract it from `unnamed_udp` to investigate unnamed UDP
  despite an opening, never add it to the measured total.
- `hours` groups complete minutes by their start time, keyed by UTC Unix
  hour in seconds. Convert keys to local time. At most 25 buckets cover a
  run spanning two partial hours and the hours between them. Sum windows,
  partial-window counts and corresponding byte fields before dividing.
  A partial clock hour is not a full hour. No app, host or device names
  enter these buckets. They cannot reconstruct a connection-level join.
- `app_of_named_pct` divides recognized named bytes by named bytes.
  `app_of_all_pct` includes independently confirmed app-only bytes and
  divides by measured client bytes. An empty denominator returns null.
- `selected_of_eligible_pct` measures bytes in nominated stable tuples
  relative to all eligible increments. This is selection coverage, even
  if an optional reader skipped. Check `sensors` separately.
- Evaluate the 50–60% name and 80% application-among-named goals only on
  comparable windows. Verify attribution accuracy on known transfers.
  The healthy-operation threshold and classification goals are independent.

## Compare a pilot with Console collection

Use the [time-aligned comparison](../../../docs/traffic-quality.md#compare-a-ram-pilot-with-v3)
from the control checkout. Save two reports from the same run in an
ignored private directory. Choose boundaries near actual production
polls, a multiple of five minutes apart. The first report establishes
the baseline. Keep the pilot running through the second reading.
Use the original manifest and Git revision in the private journal.
Starting a new build discards the connection registry, so never splice
different runs. The unmodified production sampler continues independently.

For each paired period the pilot records minute increments for flows
present at both boundaries (`minute_continuous`), at the end only
(`minute_new`), at the start only (`minute_ended`) or at neither
(`minute_transient`). Their sum must equal the paired pilot total.
These are minute boundaries. A five-minute reader can miss a connection
present for several of those minutes. Check `comparison.last.edge_skew_s`
for the maximum absolute boundary offset of that pair. The totals field
adds those offsets across pairs. A missing pair is separate from a lost
minute. Never convert either to a measured zero.
