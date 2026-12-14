# Continuous traffic pilot in RAM

The pilot runs on the router as a separate experiment. It does not update
Console, the production v3 evidence files, traffic rules, resolvers or
service supervisors. A failure only stops this observer. It has no boot
hook, scheduler entry, upload job or automatic recovery loop. The running
firmware and the Entware interpreter must stay accessible. Keeping working
data in RAM does not make removing a mounted drive safe.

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

## Memory and fault isolation

Use a private directory on [tmpfs](https://docs.kernel.org/filesystems/tmpfs.html)
with swap disabled and Python bytecode and core dumps disabled. No packet
file, DNS journal, lease list, endpoint list or app-to-device history is
written. The only ongoing publication is a bounded aggregate replaced
atomically each minute, containing the latest interval and totals. The
operator report reads that aggregate over authenticated SSH. Keep its
contents private. It disappears on reboot.

A [netlink overflow](https://man7.org/linux/man-pages/man7/netlink.7.html)
or incomplete required queue invalidates the current measurement. Discard
unconfirmed state, subscribe again and take a fresh baseline. Record the
gap. The third loss stops collection. Check filtered socket drops using
[PACKET_STATISTICS](https://man7.org/linux/man-pages/man7/packet.7.html).
An absent final record or stale worker is never a successful sample.

Once per five minutes the largest eligible UDP increments in the preceding
minute can nominate up to three connections for the [optional probes](udp-pilot.md).
The parent continues reading events. Only one short-lived child runs at a
time using [copy-on-write](https://man7.org/linux/man-pages/man2/fork.2.html).
No new packet processing starts for nDPI until the kernel filter has been
installed and privileges dropped. A sensor failure leaves the byte ledger
intact. A status of 'memory' means skipped. Check the sensor statuses
before interpreting target volume or missing labels.

These are operating limits chosen for this experiment.

| Condition | Action |
| --- | --- |
| Less than 128 MiB available before the pilot or a sensor | Decline startup or skip that sensor |
| Less than 96 MiB available during collection, more than 48 MiB peak parent RSS or load above six | Stop |
| Process CPU including children above 15% of a core for one window | Stop |
| Swap enabled, storage state or error counter changes, emergency DNS guard fails or DNS control query fails | Stop |
| Missing operator heartbeat for more than 90 seconds | Report stale while the process still exists |

The main loop checks resources every two seconds and DNS at five-minute
boundaries. It also checks DNS before extending the trial. A short pressure
spike can stop the run between published summaries. Inspect the reason and
current health before another attempt. The original selective UDP and lab
storage guards are unchanged.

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
pairs, measured bytes, DNS and creation events, CPU at most 10% of one
core on average and sufficient memory. This decides whether it is safe to
keep observing. It does not authorize promotion to production.

- `dns_pct` and `named_pct` divide respectively DNS-attributed bytes and all
  single-name bytes by measured client bytes. A matching TLS name does not
  add a second copy of the same DNS bytes.
- `app_of_named_pct` divides recognized named bytes by named bytes.
  `app_of_all_pct` includes independently confirmed app-only bytes and
  divides by measured client bytes. An empty denominator returns null.
- `selected_of_eligible_pct` measures bytes in nominated stable tuples
  relative to all eligible increments. This is selection coverage, even
  if an optional reader skipped. Check `sensors` separately.
- Evaluate the 50–60% name and 80% application-among-named goals only on
  comparable windows. Verify attribution accuracy on known transfers.
  The healthy-operation threshold and classification goals are independent.
