# Independent EVE comparison for one control device

This optional, offline diagnostic checks whether another parser saw a name at
the start of the same connection. It consumes one short [Suricata 8 EVE
stream](https://docs.suricata.io/en/suricata-8.0.3/output/eve/eve-json-format.html)
from one sensor. It never opens a capture interface or contacts the router.
The ordinary [traffic lab](traffic-lab.md) and production gates are unchanged.

## Before a field test

1. Run `python3 -B tests/test-attribution-suricata.py` from the repository root.
   The synthetic events cover TLS, QUIC, DNS v3 and IPv6 without a sensor.
2. On an authorized test computer, choose a short, controlled transfer with
   a known service. Use its own pre-NAT interface. Confirm a single unchanged
   client lease, synchronized clocks and visibility of both directions.
   An ordinary NAS port cannot observe all other clients. Do not mix sensors,
   interfaces, reboots or address ownership changes in a single input.
3. For a future temporary sensor, direct [EVE output](https://docs.suricata.io/en/suricata-8.0.3/output/eve/eve-json-output.html)
   into a restricted local Unix stream socket in RAM. Start a private listener
   first and pipe its newline-delimited output into the command below. Disable
   on-disk logs, file extraction, payloads, packet capture, core dumps and swap.
   Limit events to flow, TLS (custom SNI and JA3 including its full string),
   QUIC and detailed DNS v3 A/AAAA answers. Enable client JA3 computation in
   the test profile. Stop after the test connection closes and the sensor has
   flushed its flow event. Remove the listener and temporary sensor. An
   interrupted feed, packet loss or an unclosed flow makes a negative result
   inconclusive.

```sh
python3 -I -S -B modules/traffic-observatory/tools/attribution/suricata_eve.py
```

Stdin accepts one JSON event per line. A window is limited to 16,384 events,
8 MiB total and 64 KiB per line. A malformed JSON line or size violation
rejects the whole window. No credentials, packet contents, client identifiers
or hostnames appear in the CLI output. Treat the input and in-process results
as private. Do not store EVE reports in Git.

## Interpreting the counts

- `flows` counts distinct parsed TCP and UDP flow IDs. `candidates` counts
  flows with one accepted name. `tls` and `quic` split that count by source.
  Optional counters absent from the output are zero. These are counts of
  connections, not byte coverage.
- Require the same flow ID, client-to-server address and port pair, transport,
  and a handshake timestamp in the first three seconds of the flow before
  its end. Duplicate records collapse. Conflicting spans or names invalidate
  the ID. A client extension list in JA3 or QUIC must include server name
  and exclude encrypted client hello. Missing visibility or [ECH](https://www.rfc-editor.org/rfc/rfc9849.html)
  leaves the name unknown. Sensor events may lag a handshake, so the short
  window can deliberately miss some names.
- `dns_match`, `dns_disagree`, `dns_ambiguous` and `dns_unavailable` compare
  the candidate with direct address replies for the same client and peer
  already seen at flow start. The latest TTL per name wins, capped at ten
  minutes. More than 128 usable replies per pair give `dns_overflow`.
  [DNS v3 responses](https://github.com/OISF/suricata/blob/suricata-8.0.3/src/output-json-dns.c#L412-L424)
  run from resolver to client. Grouped responses, CNAME chains and later
  lookups cannot supply this check. It measures agreement with observed
  answers only. A matching answer cannot create a missing SNI.
- `read_hosts(lines)` supplies private candidates to the offline comparison.
  At least one usable TCP or UDP flow record is required in the input.
  Join each to exactly one established client, tuple and connection start.
  Use the original router increments once. EVE totals, protocol guesses and
  DNS comparisons grant no additional bytes. A match does not establish a
  WAN crossing or prove the application. Use the known test service to
  check precision independently.
