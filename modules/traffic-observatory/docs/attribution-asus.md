# Offline ASUS application counters

Use the experimental reader on the operator computer to cross-check client
volumes. It accepts an existing private export on standard input. It never
contacts ASUS, logs into the router, changes settings or publishes data to
Console. No firmware feature needs to be enabled for an offline test.

## What Merlin exposes

The [Bandwidth Monitor implementation](https://github.com/Asuswrt-Merlin/asuswrt-merlin.ng/blob/main/release/src/router/www/AdaptiveQoS_Bandwidth_Monitor.asp#L1427-L1458)
requests a separate response for the selected client. In the BWDPI version
[getTraffic.asp](https://github.com/Asuswrt-Merlin/asuswrt-merlin.ng/blob/main/release/src/router/www/getTraffic.asp)
returns JavaScript. The unfiltered device list and router totals have
different meanings. Only the selected client's application array is eligible.
Merlin [reads the name and two counters](https://github.com/Asuswrt-Merlin/asuswrt-merlin.ng/blob/main/release/src/router/www/AdaptiveQoS_Bandwidth_Monitor.asp#L1112-L1136)
and [converts byte increments to bits per second](https://github.com/Asuswrt-Merlin/asuswrt-merlin.ng/blob/main/release/src/router/www/AdaptiveQoS_Bandwidth_Monitor.asp#L119-L157).
The [two icon identifiers](https://github.com/Asuswrt-Merlin/asuswrt-merlin.ng/blob/main/release/src/router/www/AdaptiveQoS_Bandwidth_Monitor.asp#L710-L735)
are treated as an opaque pair. Verify the layout on the installed build
before using it. Never evaluate script responses or save credentials in an
export. Keep hourly Traffic Analyzer data and DNS DPI in separate experiments.

## Replay a sanitized sample

Use one JSON object per line. These synthetic samples span five minutes.

```sh
python3 -B modules/traffic-observatory/tools/attribution/asus_realtime.py --interval 300 <<'JSON'
{"at":100,"epoch":"run-a","complete":true,"clients":[{"client":"a","owner":"lease-a","apps":[["STUN",20,10,7,9],["Zoom",5,15,2,6]]}]}
{"at":400,"epoch":"run-a","complete":true,"clients":[{"client":"a","owner":"lease-a","apps":[["STUN",25,20,7,9],["Zoom",10,40,2,6]],"reference":[100,10,30]}]}
JSON
```

Expect 45 bytes in the firmware sample. STUN accounts for 15 and the
reviewed service for 30. The independent reference reports 40 bytes. The
absolute directional difference is five bytes. Only one client interval
qualifies for this comparison.

- Use UNIX seconds for `at` and the actual spacing in seconds for
  `--interval`. Use a new `epoch` for every counter restart or firmware
  change. Set `complete` to false for an interrupted sample, including
  responses with an uncertain client or collection time.
- Use private pseudonyms for `client` and the verified ownership generation
  `owner`. Change the owner on lease reassignment or any identity gap.
  Tokens accept up to 64 ASCII letters, digits, hyphens or underscores.
- Each row in `apps` contains the exact label, cumulative client upload and
  download bytes, then the two numeric identifiers. Decimal counter strings
  are accepted. Preserve full integer precision. Never substitute displayed
  rates or a device total. The optional `reference` on the second sample
  contains the previous timestamp and independent **interval** upload and
  download bytes for the same client and window.

The reader retains two adjacent snapshots. Input lines are limited to
1 MiB and 256 clients. A malformed record, duplicate client or identifier
pair, duplicate timestamp or time reversal fails the stream with exit code 2.
A gap or changed epoch discards the pair. A changed owner, missing row,
renamed application or decrease in either direction prevents use of the
affected pair. Individually stable rows can still contribute to a partial
interval. Only fully paired clients with aligned references contribute to
`comparison`. Absolute differences are taken per client and direction
before summing. Zero comparison intervals means no agreement measurement.

The result contains aggregate volumes only. `partial_intervals` is a subset
of `observed_intervals`. `skipped_pairs` counts adjacent pairs with no
usable measurement. Missing measurements produce `unavailable` and null
volumes. A stable idle pair yields zero. The [existing label classifier](../router/lan-asus-labels.py)
recognizes reviewed service labels. Reserved identifiers, protocols, STUN
and unreviewed names cannot provide service credit. An application counter
has no connection identity. Keep these totals outside WAN totals, flow bytes,
domain coverage and production release checks.

Run `python3 -B tests/test-attribution-asus.py` for the synthetic cases.
