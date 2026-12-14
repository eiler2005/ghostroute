# Investigating unnamed UDP traffic

A long UDP transfer can dominate a short observation even when its opening
was missed. This optional pilot asks three questions about selected IPv4
connections. Did any packet cross the provider interface? Was there an
identifiable protocol exchange? Is there independent evidence of a domain or
application? Each answer has its own confidence and scope.

## Operating boundary

Use `modules/traffic-observatory/bin/traffic-udp-pilot` from the trusted
operator checkout over SSH. The pilot has its own RAM directory
`/tmp/ghostroute-udp-pilot`. Keep swap disabled. Do not start the ordinary
[traffic lab](traffic-lab.md) alongside it, remove that lab's stop markers,
change its resource checks or enable extra firmware logging.

| Command | Use |
| --- | --- |
| `start "$WHEEL_DIR"` | Explicit short observation with four 300-second intervals |
| `report` | Read the pilot results and check which measurements completed |
| `stop` | End this pilot early if the network or router is under pressure |
| `day "$WHEEL_DIR"` | Explicitly request 24 hours only after storage recovery and successful short checks |

Use the same local wheel directory as `traffic-lab-bundle`. The operator CLI
checks the pinned ARM wheel and member digests, sends the fixed manifest and
verifies each file in a fresh root-only tmpfs directory. Native self-test,
DNS and a snapshot must pass before starting. The optional
`GHOSTROUTE_PILOT_SSH_ALIAS` selects a trusted operator profile with strict
host verification. A second start refuses to overwrite an existing directory.
There is no reboot hook, database migration or production collector change.
After collecting the private summary, retain the stopped directory in RAM
until reboot or remove only that pilot after verifying it has stopped.
The `stop` command requests a cooperative stop, then check `report` for
`stopped`. A missing worker without a final record is an interruption.

Run `./tests/run-traffic.sh --udp-pilot` locally before use. The normal lab
and attribution fixture groups cover the shared readers. The native test
also runs on the target using synthetic packets before any live filtering.

During [emergency DNS operation](../../recovery-verification/docs/usb-replacement.md#emergency-dns-mode-until-usb-replacement)
limit investigation to a separately authorized short check. Leave the recovery
mechanism intact. Stop on deteriorating DNS or connectivity. Keep results
private and record the software revision, elapsed time, missed intervals and
resource failures in the operator journal. A degraded run cannot qualify a
release.

The short mode requires working DNS, an unchanged ext4 error count and a
healthy RAM log rotator when storage is read-only. The daily mode requires
writable ext4 with zero reported errors and no emergency DNS mount.
Both require at least 64 MiB free in tmpfs, no swap, load averages at most
six and 128 MiB available before starting expensive readers. Stop on a drop
below 96 MiB while observing. The parent checks the stop marker between
reads and during waits. DNS is checked before and after each sample.

## What the timer measures

Each five-minute slot starts with two counter snapshots about six seconds
apart. Rank the largest positive UDP increments outside DNS and ordinary
HTTPS with stable kernel identity, reply tuple and matching lease and device
ownership. Run three readers sequentially for up to seven seconds on WAN,
five with nDPI, and thirty for STUN. A final snapshot closes a roughly
50-second sample. Idle slots remain in the report. The sampling duty cycle
is deliberately low. Four slots are a 20-minute diagnostic, without
continuous packet capture. No packet contents are written to disk.

`wan_span` is the independent interface delta for the whole completed run.
`wan` contains only the sample windows. `stable_bytes` includes only
surviving, identity-checked client connections in those windows. The
Flow Cache agreement ratio compares paired counters only. A perfect ratio
on a small overlap cannot establish complete accounting. The supplemental
readers annotate only `selected.bytes`. Their subsets can overlap.
`eligible_udp_bytes` applies the port and transport filter to all stable
increments in the sample. `selected_of_eligible_pct` shows how much the
initial ranking retained, including the effect of bursts that started
after selection. Earlier samples without this field leave the ratio unset.

## Interpreting a selected connection

**WAN evidence.** The direct path check requires a single IPv4 default matching
the configured WAN and a stable source-NAT mapping. The kernel reply tuple
supplies the translated port. A socket filter selects only the corresponding
IPv4 and UDP headers on that interface. Recheck the connection identity,
mapping and interface after observation.

- `wan_both` means matching headers were observed in both directions.
- `wan_one` means only one direction was witnessed.
- `unknown` leaves the path unresolved. Offload, an idle interval, a proxy
  terminating the connection, a changed mapping or an unsupported topology
  can prevent a match. Missing packets do not prove a local transfer.

A public destination, DNS answer or port alone cannot prove WAN traversal.
The probe cannot establish how many bytes the provider billed. For overall
volume use the [independent network counters](traffic-observability.md#internet-and-local-network-counters).

**STUN evidence.** For up to three selected tuples the LAN observer admits
only IPv4, UDP and STUN Binding headers in either direction. A request and
a success response must share the same transaction ID on opposite legs
within ten seconds. Require at least two distinct completed exchanges on
one unchanged connection. Retransmissions cannot increase this count.
The check does not authenticate STUN messages. Loss, exhausted limits or
insufficient resources invalidate the observation.

A 30-second check can catch periodic [consent checks](https://www.rfc-editor.org/rfc/rfc7675.html#section-5.1)
on an already active WebRTC connection. Other applications can use STUN too.
The observer starts in its own interpreter without loading the snapshot
readers. It checks for 128 MiB available after startup and at least 112 MiB
during observation. A `memory` result invalidates its evidence for the slot.
[Multiple protocols](https://www.rfc-editor.org/rfc/rfc9443.html) can share
one tuple, including DTLS, media and TURN data. Even repeated Binding
exchanges cannot assign all bytes to STUN, identify an application or
supply a missing hostname.

**Protocol comparison.** The ordinary NFStream reader limits nDPI to
12 packets per flow. The extended reader restricts both directions to up to
three selected tuples and allows 32 packets per flow. It enables
`rtp.search_for_stun` and sets `stun.max_packets_extra_dissection` to 24 within
that budget. The [nDPI 5.0 defaults](https://github.com/ntop/nDPI/blob/5.0/src/lib/ndpi_config.c#L157-L176)
and [RTP dissector](https://github.com/ntop/nDPI/blob/5.0/src/lib/protocols/rtp.c#L340-L359)
explain why this may help when observation starts midstream. An unsupported
native API leaves the extended probe unavailable. Compare observations on
the same stable tuples and report differing packet visibility. A higher
match count alone cannot isolate the effect of the settings.

## Accounting and acceptance

Count each measured bidirectional connection increment once. STUN,
WAN sightings, firmware hints and nDPI results can describe the same
increment. Never add their volumes to each other, to client totals or to
WAN counters. Retain unidentified bytes and separate skipped observations
from completed checks with zero matches.

Use the [coverage definitions](../../../docs/traffic-quality.md) for a
comparable sample. Report DNS bytes and all confirmed name bytes separately
against total sampled bytes. Divide named application bytes by named bytes
only when the latter is positive. Show end-to-end application coverage
separately. A protocol, a cached guess or a shared address earns no domain
or application credit. For a known test transfer, compare the result with
the actual application and, where available, a [private process observation](local-processes.md).
A sample of the largest unnamed flows cannot estimate whole-network coverage.

The pilot accepts unchanged connection-bound names from a fresh production
baseline. A legacy snapshot without identity and name fields leaves the
DNS and name percentages unavailable. Check `unassessed_bytes`. ASUS
firmware-only labels are hints. A conflicting label earns no app credit.
An independent recognized nDPI service without a hostname can contribute
to `app_only_bytes`. The catalog ratio uses only named bytes. Evaluate
the 50–60% name and 80% named-application goals on representative complete
client intervals after recovery, outside this selection.
