# Comparing traffic attribution on the same bytes

This is an opt-in diagnostic for the [RAM lab](traffic-lab.md). It asks two
different questions. How much traffic can be tied to a destination name?
How much of that traffic can the catalog assign to an application family?
The experiment leaves traffic-facts v3, Console, production timers, routing
and saved history unchanged.

![One counter source and independent name and application checks](../../../docs/assets/diagrams/ghostroute-attribution-lab-en.png)

## Fix the denominator first

Use the [WAN and LAN report](traffic-observability.md#internet-and-local-network-counters)
for physical Internet usage and local forwarding. It can miss traffic switched
entirely between wireless or wired peers. The experiment measures eligible
IPv4 TCP and UDP client connections. An external destination alone cannot
prove a physical WAN crossing. A proxy can create a second connection.
Keep client, WAN, local, proxy and firmware totals separate.

Use the same [per-lease increments](traffic-lab.md#client-intervals-in-ram)
for every variant. Sum upload and download once. Reject lease changes,
ambiguous tuple reuse, counter resets and incomplete dumps. Every admitted
byte stays in the denominator even when no classifier recognizes it.

| Metric | Interpretation | Pilot target |
| --- | --- | --- |
| F | All admitted client flow bytes | Check both directions independently |
| D / F | Bytes whose selected name came from a client DNS answer | Report separately |
| H / F | Bytes with a single accepted name, including D | 50% minimum, 60% stretch |
| A / H | Named bytes assigned to an eligible app family | 80% minimum, 90% stretch |
| A / F | App bytes across the entire sample | Report separately, 40% at both minima |

An empty denominator gives `null`. A direct host that also has DNS support
counts once under the selected source. Shared-address consensus, generic
protocols and guessed vendor names do not contribute to A. These thresholds
measure coverage. Accuracy requires known traffic. The
[production checks](../../../docs/traffic-quality.md) retain their own targets.

## Compare four variants

| Output | Name evidence | Catalog |
| --- | --- | --- |
| `control` | Existing lab join | Current |
| `hosts_only` | Lab plus accepted additional observations | Current |
| `catalog_only` | Existing lab join | [Pilot catalog](attribution-catalog.md) |
| `candidate` | Lab plus accepted additional observations | Pilot catalog |

The lab keeps only its latest private slice in the existing RAM ledger.
The comparison marker, exact lab directory and both lab environment variables
must agree. A binding failure, more than 2,048 increments or a slice above
512 KiB prevents publication of that slice. The existing 6 MiB ledger cap
takes precedence. An operator read verifies age (at most 330 seconds) and
reconciles each lease and direction against the interval. Slice names are
scored before the ordinary history's 8 KiB name budget. Retained history can
therefore have fewer labels. Never compare unrelated periods as a paired test.

A trusted operator pipe carries the slice directly into the local
[comparator](../tools/attribution/compare.py). It matches original addresses,
both ports and transport to a unique witnessed opening within three seconds.
Shared or conflicting evidence gets no new credit. Two observations of the
same opening from one source are ambiguous. A missing opening stays unknown.
Only include observations from the same clock, lease and sensor population.

- [sing-box](attribution-singbox.md) supplies candidates from a disposable
  instance. A TLS or QUIC name seen by the proxy alone may be an outer
  name. Only independent confirmation can give it credit. HTTP can supply
  a name directly. Replay and proxy byte counters add no traffic.
- [Suricata EVE](attribution-suricata.md) can supply an independent
  pre-NAT handshake for a controlled client. Reject unverified extension
  lists, encrypted names and mismatched flow identities.
- [ASUS Bandwidth Monitor](attribution-asus.md) accepts private offline
  exports for a separate client and direction comparison. It has no flow
  identity. Keep firmware, Flow Cache and short nDPI observations separate.
- For unnamed UDP check the anonymous per-interval transport breakdown,
  opening gaps and the largest client contribution. The daily peak belongs
  to a single interval. Different intervals can have different leaders.
  Diagnostics overlap. Never add them together or infer an app from a port.
  Consult [process evidence](local-processes.md) only on an authorized host.

## Run after storage recovery

1. Complete [storage and DNS recovery](../../recovery-verification/docs/usb-replacement.md)
   first. Keep the existing collector and verified private rollback revision.
   Check the protected channels including anyT before and after the pilot.
   Never change the live resolver, proxy or firewall to run this comparison.
2. Run the three local groups below. Follow the [lab prerequisites](traffic-lab.md#operator-procedure)
   for the pinned wheels and trusted operator environment. Use a fresh lab.
   Never overwrite a running or stopped lab. The comparison installer also
   rejects a DNS rescue marker and a read-only ext4 mount. The scheduler
   rechecks these conditions before each slot and stops on a storage fault.
3. Start with four five-minute deltas. The first snapshot is a baseline.
   An extra boundary consumes the last handoff. Periodic native probes stay
   off during the comparison. No extra router job or persistent write is needed.

```sh
tests/run-traffic.sh --collection
tests/run-traffic.sh --coverage
tests/run-traffic.sh --attribution
lab=modules/traffic-observatory/bin/traffic-lab
tools=modules/traffic-observatory/tools/attribution
"$lab" preflight
"$lab" install-comparison "$WHEEL_DIR"
"$lab" status
"$lab" continuity
```

Use the first **scheduled** slot in UNIX seconds from `continuity`. The first
status appears when the baseline slot finishes. Keep the operator computer
awake with non-interactive trusted SSH available. The [watcher](../tools/attribution/watch.py)
reads the latest comparison 45 seconds after each boundary. It skips past
intervals, rejects stale data and stops after three consecutive misses.
Redirect only aggregates into a new private file outside Git.

```sh
umask 077
python3 -B "$tools/watch.py" "$first_slot" --slots 4 > "$private_trial"
```

For a single controlled interval, supply the optional private JSONL streams
from the same experiment through local RAM paths or pipes. Wait for the
boundary snapshot to publish. Verify each sensor independently. Zero
candidates can indicate an unavailable sensor. Do not mix this output with
the watcher's samples. The watcher only compares the two catalogs on
existing names. It does not configure or start external sensors.

```sh
"$lab" compare --sing-box "$proxy_stream" --eve "$eve_stream"
```

A retained private interval ledger supports a separate catalog-only replay.
Choose ascending UNIX boundaries spanning at most a day. Only fully contained
intervals contribute. Missing names and past handshakes cannot be recovered.

```sh
python3 -B "$tools/compare.py" --history "$begin" "$end" < "$private_ledger"
```

## Decide whether to proceed

Use controlled Internet transfers in each direction and a local-only
transfer first. Compare against aligned independent counters on the same
population. Require at least 95% directional byte agreement, at least 98%
verified client attribution and zero wrong client, domain or app assignments
on controlled examples. Mark a missing reference inconclusive. Confirm that
local-only volume did not inflate WAN usage and that proxies were counted
once. Record sensor health, bundle and catalog revisions, observation times,
resource stops, continuity and the independent checks in the private journal.

Only after the short checks succeed, use `install-comparison-day` on a fresh
lab and its own scheduled baseline. For a day with external evidence, collect
one `compare` result per slot with the same sensor selection throughout
instead of the automatic catalog comparison.

```sh
"$lab" install-comparison-day "$WHEEL_DIR"
# Get the new scheduled baseline from continuity before starting the watcher.
python3 -B "$tools/watch.py" "$day_first_slot" --slots 288 > "$private_day"
python3 -B "$tools/compare.py" --day "$day_first_slot" < "$private_day"
"$lab" continuity --intervals
```

The reducer sums bytes before division. It rejects duplicate or overlapping
slots, delays over 30 seconds, mismatched totals and mixed sensor selections.
It requires at least 286 complete event handoffs in 288 slots, more than
99% of the day in measured deltas, no missing counters and at least 10 MiB.
Event subscription time is reported separately. A pass applies only to
the experimental ratios. Review independent tests and the live release
check separately. A short run cannot qualify production.

For a separate DNS trial follow the [numbered log procedure](traffic-observability.md#cron-traffic-evidence).
The repository fragment requests `log-queries=extra`. Verify the effective
setting, bounded RAM log destination and rotation before any service change.
Upgrade both `dns-query-snapshot` and the catalog discovery reader first.
Restore plain logging before reverting either reader. The DNS fixture tests
interleaved clients, CNAME resolution and a wrong requester. It cannot
predict real traffic coverage.

For rollback, interrupt the local watcher, run `"$lab" stop` and verify the
worker and its readers have exited. Stop any disposable test sensors.
Follow the [lab rollback procedure](traffic-lab.md#stop-and-rollback).
Do not reset or restore the production database.
