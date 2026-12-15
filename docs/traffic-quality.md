# Traffic quality and release checks

GhostRoute measures byte volume and labels sampled connections separately.
A high match rate says how much observed traffic has evidence for a name.
It does not prove that the sampler saw every byte on the network.

![Flow bytes, DNS coverage, application coverage and release decisions](assets/diagrams/ghostroute-traffic-coverage-en.png)

The [experimental attribution comparison](../modules/traffic-observatory/docs/attribution-v2.md)
uses its own offline tests and coverage targets. Results remain diagnostic.
The [day review and production checklist](traffic-pilot-acceptance.md)
connects those targets to controlled transfers, storage checks and rollout.

## Measurement contract

The [reader](../modules/traffic-observatory/docs/traffic-observability.md#cron-traffic-evidence)
observes conntrack counters and DNS logs in bounded RAM windows. The
[report](../modules/traffic-observatory/bin/traffic-facts) links observed flow
bytes to DNS answers. The [catalog](../modules/traffic-intelligence/lib/app-family.mjs)
matches a name to an application family. Console prepares rankings from the
result. A label never creates additional traffic.

Use a single `traffic-facts --json today --with-evidence` report. The live
check obtains it from the router with local report and time overrides
disabled. The [coverage diagnostic](../modules/traffic-intelligence/README.md#traffic-coverage)
also accepts an existing report for investigation. Offline examples and
replays alone cannot approve a release.

| Quantity | Population |
| --- | --- |
| F | Unique measured LAN flow bytes from both event and snapshot sources, including detail covered by device counters |
| D | Bytes in F with an eligible name backed by a DNS answer from the same client for the destination IP |
| H | Identified flow bytes from D or a verified connection host, counting a matching pair just once |
| A | Bytes in H matched to a client-facing catalog entry |
| C | App-only consensus bytes among otherwise unnamed flows |
| DNS coverage | D / F, reported independently and flagged below 80% |
| Destination coverage | H / F ≥ 80% |
| Application coverage | A / H ≥ 80% |
| End-to-end app coverage | (A + C) / F. Two stages at 80% guarantee only 64% end to end |

A device or tunnel counter may already include a flow. Never add those totals
to F. DNS popularity, provider guesses and residual allocations supply no
measured bytes. Background services keep their flow bytes and any verified
name. They contribute no client app bytes, even if a broad catalog suffix
matches a known vendor. An ambiguous address can contribute to C only when every
eligible same-client candidate maps to the same family. C cannot lift either
release ratio. Unknown traffic stays in F.

The gate sums integer bytes before division. With 1,000 observed bytes, 800
identified and 640 of those assigned to apps meet both thresholds. One byte
below a threshold fails even if the display rounds to 80.0%.

The release check follows the sample ID, client, address and connection time.
DNS proof needs an original timestamp within ten minutes before the observation
or verified start. A legacy start alone is usable for up to an hour. An
uninterrupted stream can retain the original DNS descriptor after the source
journal rotates. Its link remains medium confidence and creates no new DNS
query. A separate connection host must match the same single client stream
within three seconds of its creation. These are correlation windows.
A group of multiple connections cannot borrow one DNS answer. When a
supplied start is invalid or an old start has expired, a later lookup
cannot rename that flow. A refresh of the same name after connection
start cannot replace the original proof or upgrade its confidence.
A legacy single connection with no start field
can still use the observation-time window. This weaker correlation can
be wrong if the address has been reused. For app-only consensus, recheck
all candidate A records against the same client, address and time. A
pinned shared set must also match its original digest. Exclude an
unverified label while retaining every byte.
Reporting a DNS label, a connection host or a likely application does not
establish user intent.

## Compare a RAM pilot with v3

![Independent RAM, v3 and WAN readings over one period](assets/diagrams/ghostroute-ram-comparison-en.png)

The [continuous pilot](../modules/traffic-observatory/docs/ram-pilot.md)
counts verified increments every minute. Production exports separate
five-minute samples. Compare the same clock interval without assuming
the two collectors saw the same connections.

Run from the control checkout. Both reports and any saved output belong
in ignored operator storage. Keep the raw v3 report in the pipe.

```sh
export GHOSTROUTE_TRAFFIC_REQUIRE_REMOTE=1 GHOSTROUTE_TRAFFIC_FACTS_SOURCE=evidence
export GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE=1
export GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=0
export GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0
modules/traffic-observatory/bin/traffic-facts --json today --with-evidence |
  node modules/traffic-intelligence/bin/ram-compare.mjs "$BEFORE" "$AFTER"
```

The command subtracts cumulative pilot counters once and checks v3
evidence from the first poll **exclusive** to the last poll **inclusive**.
Both v3 endpoints must exist within 30 seconds of their RAM reports.
Every five-minute interval must be present. Gaps, missing counters,
host loss, unavailable QUIC, counter regressions, duplicate samples,
invalid sums and known row ceilings invalidate the comparison.
For the split-socket pilot use `sample_end` as the measurement boundary.
Both reports must share `sample_start`, have both observers active and have
zero partial windows. A bounded DNS control retry can delay publication.
Allow at most 15 seconds for startup and publication separately while
retaining the four-second measurement tolerance. Older pairs use their
original `start` and `updated` checks. Never mix formats in one pair.
The output contains aggregate counts and timestamps only.

Compare upload and download separately. `namedPct` includes DNS and
connection hosts. `appsOfNamedPct` excludes app-only matches.
`appsOfAllPct` includes such matches. The pilot can use an independent
classifier and v3 can use same-family DNS consensus. Neither observer
assigns a missing domain from a port number. A difference in observed
totals requires investigation before claiming a classification gain.
The live release check always chooses its own latest nine polls.

The pilot also reports a passive `comparison` for diagnosing differences.
It reads at most the last MiB of the router's LAN evidence in RAM, one
minute after a five-minute interval closes. The first poll is an anchor.
The next poll supplies the bytes. Both edges must be within 30 seconds
of the pilot boundaries and polls must be 300 ± 5 seconds apart.
Missing, incomplete, out-of-order and capped samples cannot count as
paired. Inspect `paired`, `skipped`, `unavailable` and the last edge times
before interpreting totals. Leading and pending minutes are outside the
paired totals. Cross-check them with the operator command above on the
same completed interval. Only that command goes through the v3 consumer.

For each direction, group by client, destination, destination port and
transport. `common` sums the smaller count for each shared group. Each
side's total equals `common` plus its own `extra` in shared groups and
its own `only` in groups absent from the other side. Omitted counters
are zero. Shared groups can hide different connections, and small time
offsets can move a burst across a boundary. Check the [scope and unnamed
TCP breakdown](../modules/traffic-observatory/docs/ram-pilot.md) alongside
the independent WAN counters. Never add proxy legs or subtract grouped
client totals from WAN to estimate router traffic.

For an independent check, use one authenticated HTTPS connection per
direction with synthetic content, for example the
[Cloudflare measurement endpoints](https://github.com/cloudflare/speedtest).
Read the client socket and original/reply conntrack counters on either
side of the transfer. Require the same tuple and connection ID throughout.
Record the smaller delta divided by the larger in each test direction.
TCP payload and network-layer counts can differ due to headers and retries.
Repeat with a LAN-only transfer and check that its tuple is absent from
external samples. Background WAN activity can continue during this check.
Then trace the test into the next production poll. A matching byte count
alone cannot prove the correct name or application.

## Comparing candidate evidence

A connection can retain a set of two to 32 distinct DNS names and their ages
at connection start, within 384 bytes. The digest covers the client, remote
endpoint, transport, stream key, start and exact descriptor. Recheck the
digest, candidate order, time bounds and surviving answers on read. A
conflicting name or malformed list leaves those bytes unmatched. A retained
set can contribute only to C. It creates no additional DNS queries.

The host reader can join bounded, contiguous segments and records of one
TLS ClientHello within three seconds. A gap or conflict cannot supply a host.
Existing proxy evidence is restricted to the same connection. Never raise
logging levels or alter live routing to improve this score.

Use the [RAM-only router lab](../modules/traffic-observatory/docs/traffic-lab.md)
to compare firmware labels and short UDP classifier observations. Its
protocol counts cannot lift D, H, A or C. The production quality check
continues to read the normal v3 stream independently.

The [five pilot checks](../modules/traffic-observatory/docs/traffic-lab.md#five-checks-for-the-pilot)
compare paired acceleration counters, client linkage, protocol labels, H/F
and (A + C)/F. They have separate byte populations. Passing an individual
comparison never overrides this release check or proves independent total
volume. Private on-host process hints remain outside the five measurements.

The [client day report](../modules/traffic-observatory/docs/traffic-lab.md#client-intervals-in-ram)
checks a second population. Only validated connection generations and matching
leases contribute to its totals. Read the actual seconds and event intervals
alongside its DNS, host and app percentages. Missing intervals cannot be
extrapolated. The compact day of short acceleration probes has a separate
slot count. Neither report changes production release decisions.

Check [publication continuity](../modules/traffic-observatory/docs/traffic-lab.md#sampling-continuity)
independently. The daily target needs at least 286 of 288 ledger publications.
Compare full, partial and missing event intervals separately. A measured
counter pair can survive a missing event batch. New UDP protocol and service
diagnostics count verified connections and cannot increase byte coverage.

Use `traffic-lab continuity --intervals` to check measured time against the
same daily target. Each missing snapshot can also cost the following delta.
A fresh replacement baseline cannot validate a stale interval. Retain the
[private aggregate and deployment revision](../modules/traffic-observatory/docs/traffic-lab.md#recording-and-comparing-pilots)
for each trial. Compare byte-weighted results on disjoint windows and keep
the current production revision if evidence is insufficient. Shared-address
app consensus excludes background names even when they match the same vendor.

## Validating accuracy

Coverage is the portion of bytes given a label. Precision requires a known
answer. The controlled fixtures in `tests/test-traffic-streams.mjs` check
expected clients, domains, classes and negative examples. The byte fixtures
compare the sampler with independent expected directional counters. Require
exact equality and zero false assignments in those fixtures. Include a shared
display name, two equal concurrent transfers, a rotated DNS answer, a conflict
and a connection closing between polls.

The common-address fixture covers four simultaneous clients across nine
polls. It checks each client, transfer direction, destination and app against
a fixed reference. One client has only a lookup after the connection starts.
The other clients cannot lend it a name. All 36 transfers must remain in
the result and the coverage gate must still fail when too many bytes are
unknown. Start hints older than an hour without a retained descriptor
remain unnamed even if an old journal line is still available.

For a field trial, keep the same scope, collection dates and client set. Compare
the candidate and the baseline on the same captured counter increments.
Separately compare against independent directional reference counters for
controlled transfers. Collect representative daytime and overnight intervals.
For a daily or weekly summary sum numerator and denominator across disjoint
polls, never average percentages or add overlapping nine-poll checks. Retain
only private aggregates on the control machine. Use the
[read-only Console history report](../modules/ghostroute-console/docs/traffic-coverage-history.md)
for daily and weekly ratios over retained facts. A retention warning can
mean that a week is only partially observed. Inspect missing polls and
per-client outliers alongside the weighted total. A good short window cannot
certify precision for arbitrary encrypted traffic.

## Release decision

Run from a trusted checkout with the Console Node runtime and Ruby.

```sh
./tests/run-traffic.sh --all
./tests/run-traffic.sh --quality
```

The first command runs local groups and never invokes the live check.
The second reads the latest nine nonempty five-minute polls from the
current day. Three consecutive blocks of three polls must each contain
at least 10 MiB. The checks allow 30 seconds of poll jitter and clock skew.
Both the generated report and the latest observation must be fresh within
ten minutes. A poll at the legacy 1,200-row ceiling or at or above 2,400
rows may be incomplete. The check conservatively rejects an exact hit on
either limit because a RAM window can span two sampler versions. Smaller
test overrides are for fixtures only. Also check each sampler status for
clipping and overload. A missing row cannot prove that a transfer was idle.
An input overflow publishes no partial poll. Check for `input_capped` and
the subsequent baseline reset even if the previous nine polls are still
fresh. Once new flow rows arrive the gap invalidates the rolling window.
A quiet window or the first polls after midnight may have insufficient
evidence. The gate never falls back to a previous, busier window.

| Status | Meaning | Action |
| --- | --- | --- |
| `invalid` | Faulty schema, broken row identity, duplicate sample, missing fact or inconsistent byte totals | Hold and verify the source and importer |
| `insufficient` | Missing, stale, future, saturated or low-volume window | Hold and inspect sampler status and the next complete window |
| `below_minimum` | One or both byte-weighted percentages fall below 80% | Hold and investigate the failing stage |
| `pass` | Arithmetic, observation window and both minima passed | Continue with the normal release checks |

Only `pass` returns zero. A reader, network or parsing error also stops
the check. The command performs no deployment. Run this check alongside the
[local test groups](../tests/README.md#traffic-layer-gates) and the existing
channel preflight, release and rollback procedures. An untested change to
DNS delivery cannot be inferred to work from a successful catalog replay.
Use a contemporaneous candidate observation when changing the collector.
Repeat the check after a release and compare the same measurement scope.

The gate checks that every selected positive flow sample has one fact,
that each fact and sample agree on their conntrack source, connection count
and observed allocation, that upload plus download and all route components
independently equal its total, and that both directional values match the raw observation.
A correct sum cannot detect an omitted connection. Review sampler
status, lost event batches, log rotation, hardware offload and client
counters separately. The report does not include every router status file.

## Candidate observation and rollback

1. Keep the candidate sampler, baseline and runtime markers in a separate,
   private RAM directory. Test the metadata filters before opening an
   observation window. Share only the read-only DNS log as an input.
   The production scheduler and forwarding rules remain under their owners.
2. Establish the initial connection baseline. Keep the same observer version
   and capture at least nine subsequent five-minute intervals. Inspect the
   status of every interval for overload, read errors and clipped data.
   A five-minute sampler cannot retroactively identify every flow that was
   open at the beginning of a trial.
3. On the trusted control host, read the isolated facts with the same v3
   reader and quality check. Compare the same sample IDs and directional
   counts with optional name evidence omitted. Document the two weighted
   ratios and their denominators. A comparison replay is diagnostic only.
4. Stop the temporary observers at their interval boundary. Remove only
   their private RAM directory. A failed gate leaves the running release
   in place. A passing gate still requires the protected channel checks
   and the [Console runbook](../modules/ghostroute-console/docs/operator-runbook.md).
5. To revert an installed version, follow the
   [accounting hook rollback](../modules/traffic-observatory/docs/traffic-observability.md#lan-accounting-maintenance)
   first if the new accounting owner was enabled. Restore plain resolver
   logging before downgrading DNS readers. Revert the release with
   `git revert <release-commit>`, run the relevant local groups, then apply
   the reviewed previous owners and Console. Verify counters, channel health
   and public delivery. Leave the historical data and additive columns intact.

## Investigating a failed stage

1. **DNS.** Compare `exactClientBytes`, `connectionStartBytes`, `sharedBytes`
   and `noAnswerInReportBytes`. A missing answer can result from clipping,
   cache reuse, a different resolver or an address used without DNS.
   Compare `startEvidence.withStartPct` and `withoutStartPct` alongside their
   respective byte totals. A cold start or missing event handoff can leave
   a large share of volume without a connection start. A small population
   of newly observed connections may have a much higher match rate.
   Check the source before increasing the time window. A source change
   cannot recover an unrecorded transaction from historical counters.
   A DNS cursor reporting `backlog_pending` may be behind. Compare event
   timestamps after the [bounded catch-up](../modules/traffic-observatory/docs/traffic-observability.md#cron-traffic-evidence).
   For high UDP volume inspect [the anonymous UDP breakdown](../modules/traffic-intelligence/README.md#traffic-coverage).
   Verify the client against the current lease and private inventory before
   attributing a spike to a device. A routing policy alone cannot identify
   the source. Never remove a busy client from the release denominator.
   If `unidentified.udp.noClientAnswerBytes` alone exceeds 20% of all
   measured flow bytes, joining the same DNS replies again cannot reach
   80% domain coverage. Look for an independent connection host, missing
   collection windows or endpoint evidence. Count direct IP use even
   when no name is recoverable.
2. **Applications.** Review the heaviest unmatched names privately. Add
   verified service suffixes before broad provider rules. Test both a real
   suffix boundary and a misleading lookalike. Compare the old and new
   catalogs on the same report, then repeat on a different window.
3. **Totals.** Compare the same clients, interval, route and direction.
   Preserve gaps across counter resets. Check [source policy and transport](../modules/traffic-observatory/docs/traffic-observability.md#lan-connection-events)
   when a selected client shares a destination with a split-routing client.
   Locally intercepted traffic can bypass ordinary device counters. A shared
   IP does not establish a shared route. Check `lan_flow_counter_scope`
   and the [client measurements](../modules/ghostroute-console/docs/client-traffic.md).
   For an independent check, bracket two reads of long-lived connection
   counters with device snapshots for the same lease. Compare directional
   changes for unchanged tuples, discard resets and record time skew.
   Accelerated traffic may bypass forwarding hooks. The [Linux flowtable
   example](https://docs.kernel.org/networking/nf_flowtable.html) illustrates
   this mechanism. Firmware-specific acceleration flags alone cannot prove
   the cause. Never add overlapping totals or silently change forwarding. See the [Console runbook](../modules/ghostroute-console/docs/operator-runbook.md#when-dashboard-totals-change)
   for the difference between collection and publication.

## Design references

- [dnsmasq logging](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html)
  supports request identifiers and requester addresses. A tagged reply
  can establish a CNAME chain without guessing by adjacency.
- [DNS reply matching](https://www.rfc-editor.org/rfc/rfc5452.html#section-9.1)
  requires matching both peers and ports as well as the question and ID.
  The observer can associate a direct public DNS exchange with its client
  without changing which resolver the client uses. A matching exchange
  alone does not authenticate the content of a DNS answer.
- [Zeek DNS records](https://docs.zeek.org/en/current/reference/logs/dns.html)
  retain answers and TTLs. [Zeek connection records](https://docs.zeek.org/en/current/reference/logs/conn.html)
  distinguish application payload from IP bytes. GhostRoute caps a verified
  client answer at the shortest TTL on its alias chain and ten minutes.
- [QUIC v1 Initial protection](https://www.rfc-editor.org/rfc/rfc9001.html#section-5.2)
  and [the v2 changes](https://www.rfc-editor.org/rfc/rfc9369.html#section-3)
  define the public Initial format. The optional helper uses the native
  [OpenSSL EVP API](https://docs.openssl.org/3.0/man3/EVP_EncryptInit/)
  for header protection and tag verification. Validate against Appendix A.2
  of both RFCs. Split Initials must retain the same tuple, version and
  connection IDs. A visible server name is evidence for one connection.
  Neither an entire session nor the user's intent can be inferred from it.
- [HTTP/3 discovery](https://www.rfc-editor.org/rfc/rfc9114.html#section-3.1)
  allows alternative UDP ports. [RFC 9287](https://www.rfc-editor.org/rfc/rfc9287.html#section-3.1)
  allows the QUIC bit to vary. [ACK ranges](https://www.rfc-editor.org/rfc/rfc9000.html#section-19.3)
  can occur alongside handshake frames. Validate ranges before skipping them.
- [ICE](https://www.rfc-editor.org/rfc/rfc8445.html#section-2) can exchange
  IP addresses and ports directly. [STUN Binding](https://www.rfc-editor.org/rfc/rfc8489.html#section-5)
  can check connectivity without naming a destination. [nDPI](https://github.com/ntop/nDPI/blob/dev/src/lib/protocols/stun.c)
  distinguishes protocol detection from application classification.
  A STUN message or a DTLS record alone identifies neither the service
  nor its domain. Never extrapolate a short sample to an entire flow window.
- [Suricata EVE](https://docs.suricata.io/en/latest/output/eve/eve-json-format.html)
  ties events to a flow identifier. The DNS transaction and the subsequent
  data connection are separate flows. GhostRoute checks the client, address
  and time when joining them.
- [Cilium DNS cache handling](https://github.com/cilium/cilium/blob/main/Documentation/contributing/development/debugging.rst)
  checks whether expired address associations still have active connections.
  GhostRoute uses a similar distinction for observation only. A continuing
  flow keeps its own start evidence. A new flow needs independent evidence.
- [NatStream](https://github.com/FastNetMon/NatStream) provides a conntrack
  exporter comparison for full-width directional counters. [nDPI](https://github.com/ntop/nDPI)
  provides a separate protocol signal. Neither a protocol guess nor an
  IP range establishes a domain.
- [DNS over HTTPS](https://www.rfc-editor.org/rfc/rfc8484.html) and
  [Encrypted Client Hello](https://www.rfc-editor.org/rfc/rfc9849.html)
  can limit name visibility. The thresholds are local acceptance criteria.
  No external service receives observed addresses or names.
