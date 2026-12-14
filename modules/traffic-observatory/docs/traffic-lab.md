# Router traffic lab

Use this optional comparison to find where traffic loses its name. Run it from
a trusted operator checkout. All new router files are private to the lab under
`/tmp/ghostroute-lab` on tmpfs with swap disabled. No packet capture file,
package installation, flash writer, cron change, reboot hook or Console access
rule is needed. The ordinary collector keeps its own cadence and state.

![Counter deltas, connection evidence and classifier comparisons](../../../docs/assets/diagrams/ghostroute-traffic-lab-en.png)

## Three different measurements

1. **Connection deltas** come from kernel counters. Require an unchanged
   client lease, tuple, kernel connection identity and reply tuple across the
   short comparison. A reset in either direction discards the pair. Sum upload
   and download once. Acceleration flags describe only the two endpoints.
   Compare device, WAN and stable unicast cache deltas independently. Their
   scopes overlap. Adding any of them to conntrack would double count traffic.
2. **Names** come from same-client DNS and connection evidence. The parallel
   five-minute collector reads the existing DNS journal and observes replies,
   TLS ClientHello, QUIC Initial and available proxy logs. It stores compact
   connection evidence in a bounded RAM window. Its separate diagnostic
   uses the [ordinary accounting definitions](../../../docs/traffic-quality.md).
3. **Classifiers** compare existing ASUS marks and a short UDP nDPI observation
   over identical stable TCP and UDP counter deltas. The nDPI reader starts
   with already open UDP flows and also follows the first observed outbound
   packet of new UDP tuples inside its short window. These short
   samples exclude connections that opened or closed between endpoints.
   They cannot measure daily traffic, supply DNS proof or authorize release.

### What the labels mean

The firmware reader follows the
[Merlin connection dump](https://github.com/RMerl/asuswrt-merlin.ng/blob/main/release/src/router/httpd/data_arrays.c)
and checks both the index and decoded category/application against the local
catalog at both ends. Duplicates, missing pairs and unstable labels are
unusable. A missing catalog does not enable any firmware service.

The [NFStream engine](https://github.com/nfstream/nfstream/blob/v6.6.0/nfstream/engine/lib_engine.c)
runs in a short-lived child. Its private packet socket filters LAN IPv4 UDP
before binding. It excludes DNS and fragments. The worker drops groups and
privileges before processing packets, disables core files, caps its address
space at 80 MiB and processes at most 16,000 packets, 384 flows and 12 packets
per flow. A dropped or truncated batch contributes no nDPI labels. Only
un-guessed results with the pinned [full DPI confidence](https://github.com/ntop/nDPI/blob/5.0/src/include/ndpi_typedefs.h)
qualify for consideration.

The observer reuses the parsed ASUS catalog within a probe only while the
file identity, size and timestamps agree. The short probe reports a separate
`ndpi_opening` group. `seen` counts newly observed leased UDP tuples.
`verified` also requires a unique kernel NEW event, no earlier tuple,
an unchanged owner and the matching final connection ID. `protocol` and
`service` are overlapping counts within that group. A lost event queue or
failed packet sample prevents confirmation. Check `incomplete_windows`.
The parent drains the kernel queue while exchanging data with the worker
and once more on exit. The wait between checks is capped at 200 ms. The
1,024 receive budget applies to the whole probe. A truncated event, lost
queue or exhausted budget invalidates the opening join for the entire probe.
Use `opening_reason` in history and `opening_reasons` in metrics to distinguish
an overflow, malformed event, reader limit, missing socket or worker failure.
Older incomplete samples carry the reason `unknown`.
The join normalizes decimal ports to the integers emitted by the kernel
decoder. NFStream receives transport length including the UDP header and
payload length excluding it.
These counts carry no bytes. The socket classifier cannot inspect the kernel
event queue. The original stable comparison remains separately reproducible.

Each classifier assigns every stable byte to one bucket. `service` requires
an exact reviewed application label. `stun`, `protocol`, `generic`, `other`
and `unknown` stay outside that bucket. Two matching services count once.
Disagreeing services become `conflict`. A generic protocol can accompany a
specific service from the other reader. Treat that service as a hint only.
An IP-only media connection may have no corresponding DNS request. Inferring a
domain from a port, a nearby lookup or another device obscures this gap.

## Client intervals in RAM

![How a conntrack observation becomes a client total](../../../docs/assets/diagrams/ghostroute-client-day-en.png)

Use `traffic-lab clients` from the trusted checkout. It prints a **private**
rolling-day report with traffic by lease, domain and application. The client
measurement uses conntrack as its sole byte source. The main Console continues
to use the published v3 contract. No reader should add this report to v3,
the firewall counters, Flow Cache or tunnel totals.

1. The existing read-only kernel dump supplies the connection ID and both
   64-bit counters from each IPv4 TCP or UDP record. The command that lists
   IDs alone retains its old format. Only an uninterrupted dump can contribute
   a client baseline. Incomplete counters have their own count. If the
   optional name join fails after the completed dump, `bindings_failed`
   invalidates the entire label batch and carried names. Counter deltas remain
   available. The v3 reader also rejects legacy DNS fallback for those rows.
2. Keep the previous tuple and ID, observation time, baseline inode and
   unique DHCP ownership in the private ledger. Support both relative lease
   durations and absolute expiry. A reused IP with another owner starts a new
   series. Reject all conflicting address and MAC pairs, including chains
   of duplicates in either order. A reset in either direction or a reused
   tuple cannot transfer bytes to the new owner.
3. For a stable connection subtract both previous counters. A witnessed NEW
   permits the first increment. An ID-matched DESTROY supplies the last
   increment or a complete short transfer between polls. An event batch
   must belong to this baseline and satisfy the time limits. An interrupted
   batch still permits stable pairs. A deliberate early flush also retains
   individually witnessed starts and completed transfers within its verified
   prefix. A truncated socket read or kernel overflow supplies no event proof.
   A successfully read idle baseline carries an explicit marker so the
   listener can catch the first short connection after idle.
   Subscription time starts after lease and baseline loading. Startup work
   consumes the same absolute slot budget. During a partial batch only a
   witnessed NEW and matching DESTROY can establish that the entire lifetime
   was observed. Unfinished connections retain the event-gap reason.
   Both dump and event processing exclude confirmed local hairpins. For
   physical link usage use the separate [WAN and LAN counters](traffic-observability.md#internet-and-local-network-counters).
4. Stage `lan-client-intervals.json` with the matching baseline. The next
   poll completes interrupted publication before calculating more deltas.
   On a gap over 330 seconds, a missing baseline or an inode mismatch, start
   a new baseline. Never spread a missing interval over later samples.
5. The on-router summary retains measured upload and download even when the
   domain is unknown. Attach one DNS or connection-host label only on the
   matching stream. A terminal counter can reuse the previous name only
   for that exact connection ID and tuple. Conflicts, shared names and
   expiry veto a single name, including on the last increment. The report
   can keep a verified connection host across a partial handoff. Only the
   private pilot may restore that host to the staged baseline after computing
   current flow facts. Both counter sources must be monotonic on the same
   live tuple, ID and lease, or the prefix must witness the new connection.
   Recheck the birth, three-second observation bound, stream hash and day.
   A veto, missing handoff or reset breaks continuity. A partial interval
   never renews DNS or qualifies as a full poll.
   The report accepts the same normalized labels as the router, including
   short suffixes.
   The operator-side `client-day.mjs` applies the shared application catalog
   and excludes background services. The router runs no JavaScript.
   Domain and app percentages divide by **all measured client bytes**.
   They cannot replace the separate v3 release check.

When a handshake arrives in the following handoff, the pilot checks its
original time against the opening (within three seconds). Only one direct
name can qualify, on the same connection ID, tuple, birth and stream key.
For an ambiguous start it must belong to the original validated set with no
expiry veto or contradiction. For a start with only expired DNS it requires
independent direct evidence. A previously revoked name stays revoked. A late
DNS log cannot renew it. This change applies only to subsequent deltas in RAM.

For a DNS pin, consider the latest wire reply for the same name and address
pair at or before connection birth. It must match the original lookup within
one second or be newer. The shortest TTL wins a timestamp tie. An older
text entry cannot restore a name after a confirmed expiry. A standalone
zero TTL without a known prior wire lifetime only suppresses its matching
log entry within one second. A later independent
lookup may qualify at birth. A log record older
than 600 seconds is ineligible even before rounding to whole seconds.

The wire observer can carry a reply into the next DNS batch only for the
same lease. A private RAM lock file holds SHA-256 fingerprints of each
lease and the published file generation (inode, modification time and size).
An absent marker, a different file generation or a new owner discards the
corresponding history. Fresh replies still require a stable owner at both
ends of the observation. The five-column wire format stays unchanged.
The pilot also rechecks this fingerprint against current leases when
consuming the batch. If a reader missed a slot, an unverified wire row
cannot identify a new owner. Matching text evidence for that address pair
is discarded as well. A direct, connection-specific handshake can still
qualify. The independent DNS text journal alone has no device identifier.

### Application evidence on shared addresses

The RAM ledger accepts a shared candidate set only from the same connection
and its original start time. It checks the stream key, the complete sorted
descriptor, the recorded ages and its digest. An omitted or malformed set
cannot identify an application. Candidate sets use only the space remaining
after individual names. No address history is reconstructed.

The private client report can include `shared` pairs of a complete domain
list and its bytes. The operator applies the same catalog rule as v3 to
**every** candidate. Mixed families, an unknown name or a background service
prevent a consensus. No single destination is inferred. The report keeps
these domains out of the list of visited names.

| Field | Interpretation |
|---|---|
| `coverage.app_bytes`, `apps` | Existing matches with one confirmed name |
| `coverage.shared_candidate_bytes` | Subset of `unnamed_bytes.shared` with a retained complete set |
| `coverage.consensus_bytes`, `consensus_apps` | Of those candidates, bytes with one unanimous client-facing family |
| `coverage.app_with_consensus_bytes` | Single-name matches plus consensus, each delta counted once |
| `coverage.app_with_consensus_pct` | Combined matches divided by all measured client bytes |

The extra fields appear only where a candidate set was retained. A value
of zero means the retained sets yielded no match. DNS and domain coverage
stay unchanged. The anonymous pilot journal rechecks the totals and omits
all candidate lists, names and family labels.

Check `age_seconds`, `intervals`, `observed_seconds`, `event_intervals`,
`missing_counters` and `rejected` before using a result. The first snapshot
is a baseline. No measured interval yields null bytes and null percentages.
A gap in event coverage can miss new and completed connections. Treat all
values as observed lower bounds. A current flag refers to the last snapshot.
Two owners of one IP have separate rows. No raw device address, domain,
process token or report belongs in a public log.

The ledger keeps up to 288 intervals entirely within the last 24 hours.
There is an 8 KiB name budget per interval. Low-volume labels beyond the
budget remain unassigned and increment `rejected.name_limit`. The 6 MiB
ledger cap includes current connection state. A failed stage leaves the
last ledger available with its original timestamp. Readers must check its
age. This adds no persistent writes. Restarting with an empty state starts
a new observation window.

### Sampling continuity

The scheduler writes a private line per completed slot in `state/slots.jsonl`.
Use `traffic-lab continuity` to read the last 288 lines without starting a
Python interpreter on the router. The latest nine entries include separate
ledger publication, sampler and measurement outcomes. The daily target
requires **more than 99%** fresh ledger publications on the five-minute grid.
Missing slots count against the target. An incomplete first day or a latest
entry older than 330 seconds cannot pass. A publication may be a new baseline.
Before the first completion the command returns `insufficient` with zero slots.
Use actual observed seconds in the client report to assess interval coverage.

Use `traffic-lab continuity --intervals` when the router has enough headroom
for the guarded ledger read. The separate `intervals.status` requires more
than 99% of 86,400 seconds in measured, non-overlapping deltas after warm-up.
It checks the last actual delta for freshness. With two isolated missed
polls, 286 publications can produce only 284 valid intervals. The two
percentages would be 99.31% and 98.61%. Neither verifies observation of
every new connection.

The byte snapshot runs first. Missing optional readers leave it intact.
If an optional process cannot start (`optional_launch_failed`), the sampler
finishes supervising the existing readers and reports a partial slot.
A brief load or memory peak at slot start permits one retry after 15 seconds
on the original schedule. Safety limits still apply. During a resource stop
the supervisor gives active readers at most 1.5 seconds to publish a checked
prefix. The extra header field on that batch prevents the ordinary flow reader
from accepting it as a complete interval. The client report distinguishes
`partial_event_intervals`, `event_intervals` and `known_event_seconds`.
Time spent waiting for resource recovery supplies no event credit.

Below 112 MiB available RAM the supervisor skips new packet readers and
requests an early handoff from active ones (`packet_memory`). The kernel event listener can continue
until the usual 96 MiB or load stop. The supervisor records the ledger outcome
before waiting for blocked children to exit. A missed status is not evidence
of a missing byte delta. Check both continuity reports.

For a bounded Linux trial the single-threaded sampler compiles the three
reader scripts after the byte snapshot, freezes the interpreter's existing
objects and forks a separate process for each reader. Only children run
reader code. Each clears inherited descriptors and environment, enables
garbage collection and opens its own sockets. The ordinary pilot still
starts separate interpreters. See [Python's copy-on-write guidance](https://docs.python.org/3/library/gc.html#gc.freeze).
Compare summed PSS from `smaps_rollup` and system `MemAvailable` under load.
Summing RSS counts shared pages repeatedly. Neither path lowers the memory
or load thresholds, changes the polling grid or writes observations to disk.

The pilot writes a single anonymous `state/lan-flow-hosts.status` in RAM.
Match `started` and `at` to the slot before using it. Inspect
`wire_reason`, `kernel_drops`, `wire_discarded`, `wire_hosts` and
`event_limit` to distinguish a quiet interval from a rejected batch.
`receive_queue_bytes` records the effective socket buffer. The lab requests
up to 1 MiB of Linux queue space if needed, without overriding kernel limits.
Any kernel drop still rejects the entire wire batch. `tls_pending_*` counts
split handshakes started, completed with a name, expired or limited.
`tls_pending_tails` counts accepted continuation segments. A terminal parse
without a usable name increments `tls_pending_no_name`, which can include
invalid inputs. `proxy_candidates` can include duplicates.
`proxy_added` counts distinct additions. `published` counts records, not bytes.

The pilot publishes the whole checked wire batch in RAM before reading the
optional proxy log. A rejected or oversized batch publishes no wire names.
`proxy_reason=not_completed` means the independent lookup did not finish.
A completed lookup adds all distinct observations together in one atomic
replacement, including contradictory names so the join can reject them.
Check the slot outcome as well as this timestamp. A deadline still makes
the slot incomplete, even if some sources produced usable data.

`unnamed_bytes` partitions the residual into gaps in event coverage, conflicting
or expired evidence, shared addresses, name budget, older unclassified rows,
TCP, UDP on port 443 and other UDP. A missing name is not proof that a
connection never used DNS. Labels plus residual must equal measured bytes.

The handshake reader accepts an exact filtered TCP continuation with matching
tuple, sequence and ACK. A complete visible SNI can survive a missing tail
inside a terminal key share or the last opaque binder of a terminal PSK.
The [TLS 1.3 PSK extension](https://www.rfc-editor.org/rfc/rfc8446#section-4.2.11)
must end the extension list. Check identity and binder counts and lengths.
At a TLS record boundary require the final key entry's declared end.
An unseen extension, duplicate type, incomplete name or ECH precludes this
shortcut. No larger packet filter or payload log is required.
QUIC CRYPTO retransmissions may use different frame
boundaries when all overlapping bytes agree, as described in
[RFC 9000 section 13.3](https://www.rfc-editor.org/rfc/rfc9000#section-13.3).
A later expired response for the same name can veto a longer-lived answer.
Proxy evidence must match the source, destination and outbound event within
three seconds. The application catalog uses reviewed service-specific entries
from the [V2Fly domain lists](https://github.com/v2fly/domain-list-community/tree/master/data)
and [service rule lists](https://github.com/blackmatrix7/ios_rule_script/tree/master/rule/Surge).
Keep general cloud hosts outside product-specific rules.

The separate `metrics.short_24h` retains up to 288 compact, anonymous short
probes in the same RAM report. Inspect observed and missing slots, actual
sample seconds, agreement by direction, classifier status and clients above
their device counters. The short probes cover only a fraction of each slot.
A full set of probes does not establish a continuous day of byte accounting.
The original nine-poll coverage check and 45-minute comparison still use
their own windows.

## Five checks for the pilot

Use `traffic-lab metrics` to see the ratios, integer numerators, denominators,
thresholds and sample age. A zero denominator gives a null ratio. Values are
rounded for display only. This command never approves a deployment.

| Check | Target | What is measured |
| --- | ---: | --- |
| Byte agreement | 95% | Sum of smaller FC/conntrack deltas divided by sum of larger deltas, paired per connection and direction |
| Client attribution | 98% | Stable unicast FC bytes linked to one client divided by all stable unicast FC bytes |
| Protocol | 90% | Stable conntrack bytes with an identified protocol above transport divided by all stable sampled bytes |
| Domain | 80% | Verified DNS or connection-host bytes H divided by all measured flow bytes F |
| Application | 80% | Identified application bytes including unanimous shared-address evidence (A + C) divided by F |

The first three rows use the most recent short observations in the last
45 minutes. The last two use the latest nine available five-minute deltas.
Check for gaps, clock skew and insufficient volume. The existing production
release gate separately evaluates H/F and A/H. An app target among all bytes
is stronger than counting app matches only among named bytes.

Keep `fc_client_link` as the fraction of all stable unicast cache bytes
linked to a client. This includes router-originated connections in the
denominator. They can carry the same data again through a proxy.
`fc_device_candidate_link` separately compares the linked bytes with those
bytes plus unresolved slots matching a device-originated conntrack tuple
at either endpoint. Collect candidate tuples before identity and counter
checks, including NAT replies. Ambiguity reduces this ratio without assigning
any bytes. Missing tuples and unknown devices can escape the candidate set.
Neither ratio proves that every client or connection was seen.

For agreement, take the minimum and maximum of each directional pair before
adding them. Opposite errors cannot cancel across uploads, downloads or
different connections. Older observations without the required detail stay
out of the corresponding ratio. No history is reconstructed.

**Independent volume verification is still required.** FC and conntrack can
share a blind spot. Their agreement on paired flows cannot certify that 95%
of all traffic was captured. A controlled comparison needs a known client,
an isolated transfer, the same time and direction bounds, a separate endpoint
byte reference and explicit overhead treatment. Inspect both directions and
reused connection tuples. Never substitute WAN or tunnel volume for missing
client bytes.

For a download control, establish a fresh IPv4 TCP socket on a known LAN
client. Read its counter and lease before starting TLS. Fetch a fixed,
hash-verified file over that same socket with compression disabled. Count
encrypted bytes at the client including the handshake and HTTP response.
Keep the connection open for the second snapshot. Reject any changed
identity or lease. Compare the download delta with the received TLS bytes,
allowing for network headers and retransmissions. An upload delta also
includes acknowledgements. Verify that the client sum reconciles with the
two directions once. This control only tests the observed transfer.

To investigate overhead, read the reply packet and byte counters from
the [same kernel record](https://github.com/torvalds/linux/blob/master/include/uapi/linux/netfilter/nfnetlink_conntrack.h).
Match the cache by the translated reply tuple. When a fresh socket has
no initial cache entry, check both the current software hits and the
accumulated software hits in the final row. An empty accumulated column
alone does not mean zero hits. Reject ambiguous rows or a reused tuple.

For example, test a download with a 20-byte [IPv4 header](https://www.rfc-editor.org/rfc/rfc791#section-3.1)
and a 32-byte [TCP header including options](https://www.rfc-editor.org/rfc/rfc9293#section-3.1).
If the software cache includes a 14-byte Ethernet header, the candidate
residual in bytes is

    reply_delta - received_TLS_bytes - 52 * reply_packets - 14 * software_hits

Repeat with different file sizes. A zero residual supports that explanation
for those transfers. It cannot establish the header sizes on another path.
Retransmissions, different options, encapsulation and hardware offload can
change the result. Never subtract a fixed percentage from client traffic
or apply this model to UDP.

### Flow Cache and connection identities

The automatic reader only inspects the existing unicast table. Normalize
zero-padded fields, match the exact original tuple for upload and the NAT
reply tuple for download, then verify both endpoints of the observation.
Require a unique lease, stable kernel ID, reply tuple and cache reference.
Keep independent traffic classes and ACK slots distinct. Unknown or conflicting
slots remain in the denominator when their counter identity is stable.
The paired comparison additionally requires both directions and unchanged
slot membership. Slot disappearance cannot be treated as a zero delta.

`traffic-lab fc-check` is a separate **operator-only** firmware experiment.
It briefly creates TCP and UDP statistics queries and removes only handles
returned by its own create calls. It refuses to start while queries exist.
It never clears existing counters or changes acceleration, policy or routing.
If interrupted, check the firmware query list before retrying. Never delete
an unknown handle. These queries are independent of the scheduled sampler.

`traffic-lab observations` returns the last anonymous client breakdown with
per-connection directional deltas, transport, ASUS category/application IDs,
reviewed application name, protocol, evidence source and confidence. Treat
the output as private. It contains neither raw addresses nor packet contents.
One source yields medium application confidence. Agreement gives high
confidence. A service conflict grants no application. A transport name alone
does not satisfy the protocol check. Observe client totals once even when
both classifiers agree.

For optional on-host attribution see the [local process comparison](local-processes.md).
The NAS runs the local observer only on explicit request. Identical one-time
HMACs match a connected socket to two consistent router snapshots around the
observation. A process observation cannot supply a missing hostname.
Unconnected UDP, a different network namespace or unavailable host access
leaves the relevant traffic unattributed.

## Operator procedure

Check the protected channels before and after the pilot. Use the existing
operator SSH environment. The router needs little-endian ARM64 Linux,
the existing Entware CPython 3.14 and standard library, working conntrack
accounting and the LAN device counter reader. The optional firmware readers
depend on the local ASUS build. Preflight requires at least 128 MiB available
memory, at least 64 MiB free tmpfs, no swap and one- and five-minute loads
at most six. Verify the checkout with the offline tests first.

Download the ARM64 manylinux2014 CPython 3.14 wheels from
[NFStream 6.6.0](https://pypi.org/project/nfstream/6.6.0/#files) and
[CFFI 2.1.1](https://pypi.org/project/cffi/2.1.1/#files) to a private
directory on the control machine as `nf.whl` and `ffi.whl`.
`traffic-lab-bundle` verifies SHA-256 for both archives and both native members
before streaming the fixed file list. Keep wheels and generated archives
outside git. Installation refuses an existing lab directory. The router must
pass a synthetic STUN test and a real read-only counter snapshot before the
worker starts.

```sh
tests/run-traffic.sh --lab
tests/run-traffic.sh --collection
tests/run-traffic.sh --coverage
lab=modules/traffic-observatory/bin/traffic-lab
"$lab" preflight
"$lab" install "$WHEEL_DIR"
"$lab" status
"$lab" hourly
# After the first five-minute delta
"$lab" coverage
"$lab" clients
"$lab" continuity
"$lab" continuity --intervals
"$lab" metrics
# After a complete pilot DNS observation
"$lab" lifetimes
```

For a **single 20-minute trial**, use `"$lab" install-trial "$WHEEL_DIR"`
in place of `install` on a fresh lab. It uses the same preflight, bundle
and native self-test. The scheduler takes five snapshots on the original
grid, launches event, DNS and handshake readers after the first four, then
exits automatically. The last snapshot consumes the final handoff and
records `boundary`. It cannot start a fifth observation. This mode skips
proxy log reads and independent classifier probes. Their reason is `trial`.
The scheduler marks missing comparisons partial. Use the four actual
deltas and their event seconds for the trial. A short trial cannot establish
daily continuity or classifier agreement. The `trial` command below only
reads results. It never starts a worker.

The standard scheduler runs for at most 576 five-minute slots (48 hours) or until
stopped or rebooted. It skips late slots. When resuming the same pilot,
pass the original Unix start time as `GHOSTROUTE_LAB_FIRST` to the scheduler
only after the previous instance released its directory lock. This preserves
the original deadline and skips elapsed slots. For a short run also pass
`GHOSTROUTE_LAB_TRIAL=1`. It refuses to start with fewer than five slots
remaining. Each short execution starts a new four-interval window, even
when reusing the grid. The first snapshot establishes a
baseline. At each slot the readers finish before the next snapshot. An
in-progress sample stops under memory pressure below 96 MiB or excessive load.
Only a fresh status and three fresh publications qualify for a successful
reader run. The controller reserves the first four minutes for the snapshot
and event readers. It may start a comparison 240 seconds into the slot with
at least 160 MiB available when readers are active, or 128 MiB if they have
already exited. The probe timeout is 48 seconds, inside the original slot.
Packet observation lasts up to 22 seconds.
Use the actual elapsed time recorded with each counter pair.

- `status` returns the last completed slot when present and the comparison
  report when present. Check their timestamps independently. The last 24
  comparisons retain device, stable flow, WAN and cache totals separately.
  Each comparison must reconcile its stable byte count with the classifier
  denominator. `clients_above_device` counts clients whose stable flows alone
  exceeded their device delta. Inspect both directions and acceleration flags
  across repeated windows. Check rule coverage and timing skew before
  diagnosing a cause. Never multiply a daily total by a short sample ratio.
  The most recent anonymous client breakdown also remains in RAM.
  A skipped slot supplies no zero measurement. Check
  `ndpi_status`, `seen_udp` and `asus_visible` before interpreting a result.
- `lifetimes` checks whether longer-lived DNS answers could account for
  missing names. The pilot alone retains a separate private, bounded journal
  of observed IPv4 answers and lease identities in RAM for up to one hour.
  Read the journal within 330 seconds of publication. The freshness check
  uses subsecond timestamps, including immediately after an atomic rename.
  The effective lifetime is the shortest TTL along the CNAME and address
  chain, capped at one hour. Discard history after a gap or lease change.
  Only previously unbound, individually keyed flow deltas with starts in
  the past hour are examined. Require one active name per client/address
  pair at connection start and an unexpired answer over ten minutes old.
  Evaluate the latest pre-start reply separately for each name. A newer
  short or zero TTL takes precedence, with the shortest TTL winning a tie.
  Later names and already expired alternatives cannot veto a candidate.
  `unique_peers` still describes the retained hour. `ambiguous_at_birth_bytes`
  counts starts with several active names. `peer_limit_bytes` records peers
  over the 32-name work limit. `retention_limited_bytes` counts starts too
  old to have any eligible reply left in the hour. Even younger starts can
  have incomplete history. These exclusions receive no candidate credit.
  Output consists of counts and candidate bytes only. The original ten-minute journal and production
  thresholds are unchanged. This check cannot recover a TTL that was
  clipped before the pilot began. It supplies no catalog or DNS credit.
- `hourly` reads an existing ASUS Traffic Analyzer file on demand. A bounded
  snapshot (up to 8 MiB) is deserialized in memory. Journal sidecars, WAL,
  changed files and insufficient resources prevent the read. The last recorded
  UTC hour anchors both windows. Check age, missing offsets and invalid rows.
  The residual `other` bucket includes unreviewed names. It is not a service
  match rate.
- `coverage` reads the pilot deltas for today and the current DNS journal
  through the trusted operator connection. The standard v3 reader uses a
  private temporary directory on the control machine and removes it on exit.
  The result contains aggregates only. Check poll count, missing intervals and
  volume. A pilot replay is diagnostic even when both ratios pass.
  Only `tests/run-traffic.sh --quality` checks the current production stream.

## Recording and comparing pilots

### Interrupted overnight runs

Record the first scheduled baseline and last published boundary. Count the
expected five-minute deltas between them separately from the available
deltas. Check unique, non-overlapping intervals, elapsed seconds and event
coverage. A missed intermediate snapshot can cost two deltas. Keep the
reason for stopping and the last sample time even if the operator stops
the runner later.

For a [storage or DNS incident](../../recovery-verification/docs/usb-replacement.md#emergency-dns-mode-until-usb-replacement),
compare the entire run with the healthy portion and the period after the
failure. Use only complete deltas inside each period. A delta crossing a
failure boundary remains in the full total. Never sum overlapping reports.
Record the router bundle and operator catalog revisions separately. Keep
private results in the ignored journal. A degraded run cannot qualify a
release even when its byte reconciliation passes.

Report DNS bytes, all named bytes and app bytes against the same flow
total. Also report single-name app matches divided by named bytes when
that denominator is positive. The gap between named and matched bytes is
the most a better single-name catalog can recover on those observations.
For unlabelled UDP, compare counters and connection identities first, then
use [process evidence](local-processes.md) on an authorised endpoint if
available. Keep unresolved traffic in the total. Port numbers or one
client's share alone cannot establish an application or a domain.

### Fixed comparison windows

For a fixed 20-minute comparison use the timestamp of a **scheduled** slot
from `traffic-lab continuity` and the full commit hash verified on the router.
Keep the observer and the operator catalog fixed throughout each comparison.
Wait at least 30 seconds beyond the end of the fourth interval before reading.
If the last snapshot is pending, wait for the ledger or the scheduler to
publish its outcome. An explicit skip can yield fewer than four intervals.

```bash
set -euo pipefail
umask 077
mkdir -p reports/traffic-pilots
modules/traffic-observatory/bin/traffic-lab trial "$first_slot" "$bundle_revision" \
  >>reports/traffic-pilots/trials.jsonl
```

The trusted reader selects whole deltas starting on those four grid points,
allowing up to 30 seconds of scheduling delay at either endpoint. A missed
snapshot can remove two adjacent deltas. There is no interpolation or search
for a better interval. A missing measurement has null coverage. Inspect
`trial.first_slot`, `trial.last_boundary`, `trial.expected_intervals` and
`observed_seconds`. The top-level window and expected count still describe
the 24-hour source ledger. The router filters in RAM. The operator pipe applies
the local catalog to private client rows and emits only the checked summary.
No new router install is needed for this read. Retain the operator revision
separately when comparing two catalogs against the same trial.

Keep the journal in an ignored directory on the trusted workstation.
Use a clean checkout matching the verified router bundle. Record the full
revision at installation. The summary validates its format but cannot attest
the remote files. For an in-place trial record the actual changed file hashes
and transition time separately. Treat mixed-version windows as diagnostic.

```bash
set -euo pipefail
umask 077
lab=modules/traffic-observatory/bin/traffic-lab
revision=$(git rev-parse HEAD)
mkdir -p reports/traffic-pilots
"$lab" clients | node modules/traffic-intelligence/bin/pilot-summary.mjs \
  --at "$(date -u +%FT%TZ)" --revision "$revision" >>reports/traffic-pilots/summary.jsonl
"$lab" continuity --intervals >"reports/traffic-pilots/continuity-$(date -u +%Y%m%dT%H%M%SZ).json"
```

The summary validates totals, labels and residuals. It keeps only aggregate
counters and coverage. Each line is a rolling snapshot. Never add overlapping
lines together. Record start and end times, restrictions, skipped probes,
resource stops and the result of the separate live quality gate in the
private trial notes. A short interval can expose a defect but cannot prove
daily stability. Retain the previously qualified revision until a candidate
passes accounting, interval continuity, controlled attribution and release
checks over comparable windows. A peak percentage alone cannot qualify it.

## Stop and rollback

Run `modules/traffic-observatory/bin/traffic-lab stop`. The stop file stays
in RAM. Allow a running comparison to finish. The lab never replaces production
files or imports historical data, so stopping it leaves the original collectors
in control. All pilot files disappear on reboot. For code rollback use the
prior reviewed revision in git. Never reuse these observer files as a Console
snapshot or enable a second traffic writer.
