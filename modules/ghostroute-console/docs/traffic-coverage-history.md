# Traffic coverage history

Run this diagnostic from the Console application directory with its installed
dependencies and a local Console data directory.

```sh
cd modules/ghostroute-console/app
GHOSTROUTE_CONSOLE_DATA_DIR=/path/to/data node scripts/traffic-coverage-history.mjs
```

By default the command looks for `../data/ghostroute.db` relative to the app.
It opens an existing database read-only, skips schema initialization and makes
no network requests. Standard output contains JSON with counts, byte totals,
ratios and time windows. It omits individual timestamps, identifiers, names,
addresses and raw records. Treat even these totals as private operator data.
Exit status 1 means the history could not be read. A successful read says
nothing about whether a release meets its quality targets.

These are retained, reconciled labels. A time-approximate or weaker DNS
match can appear here even if it would fail the live check. The original
journal and identity proof can expire independently. Run the
[live quality check](../../../docs/traffic-quality.md#release-decision)
on the current combined report to validate the same-client proof.
Background services contribute measured bytes and names, but no client app bytes.

## What the numbers cover

`daily` and `weekly` cover the previous calendar week and the current week
through `asOfUtc`. Each `start` is a Moscow calendar date. Weeks begin on
Monday. Assignment uses the flow delta's end time, including when a poll
crosses midnight. The command streams retained `traffic_facts` rows by
`event_ts_utc` range, processing at most 512 facts from one poll at a time.

The denominator `flowBytes` includes observed LAN connection and event deltas
from v3 `flow_sample` facts. It includes both volume and detail roles, with
one stored row per `fact_id` after replay. The report reads the reconciled
fact and original sample from `evidence_json`. Device totals, rollups, import
counts, normalized rows and estimates contribute no bytes. The current
[coverage classifier](../../traffic-intelligence/lib/traffic-coverage.mjs)
evaluates the saved evidence, so a catalog change can change the result.
Week percentages use sums of bytes across all retained samples.

| Percentage | Numerator | Denominator |
| --- | --- | --- |
| `dnsPct` | `dnsBytes` from exact or time-approximate DNS links | `flowBytes` |
| `identifiedPct` | `identifiedBytes` from DNS or a connection host | `flowBytes` |
| `appsOfNamedPct` | `namedAppBytes` matched by the app catalog via DNS | `dnsBytes` |
| `appsOfIdentifiedPct` | `identifiedAppBytes` matched via DNS or host | `identifiedBytes` |
| `appsOfAllPct` | `appBytes` including same-app DNS consensus | `flowBytes` |

`connectionStartBytes` is part of `dnsBytes`. `connectionHostBytes` adds
independently observed names. `consensusBytes` can identify an app when
several names compete. It adds no bytes to either name total. A zero
denominator yields `null`. These ratios describe the retained sample and
cannot establish the true volume of an unrecognized app.

## Reading gaps

- `no_samples` means no usable rows. `zero` means accepted rows total zero
  bytes. Both retain an independent `partial` flag.
- `observedSlots` counts five-minute buckets with at least one accepted row.
  `missingSlots` counts elapsed buckets without one. A quiet network,
  collection gaps and pruned data can all produce empty buckets.
- `partial` is true for the current period, missing slots, retention risk or
  excluded rows. `excludedRows` counts unreadable or unsupported flow samples
  and mismatches in identity, time or bytes. `observed` means the diagnostic
  found none of these limitations. Individual short flows can still be lost.
- `retentionRisk` means the window begins before the shortest configured raw
  retention (`shortestRawHours`). Use the same retention environment as the
  collector. Service and unclassified facts default to 24 hours. Compact
  retention caps other raw facts at two days. Older weeks will often be
  partial, and selective pruning can bias ratios upward. Aggregates cannot
  restore discarded sample evidence.

Run `node --test tests/traffic-coverage-history.test.mjs` from the app
directory for the offline database and CLI tests.
