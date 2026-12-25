# Experimental USB write reduction

[Architecture](../../../docs/architecture.md#how-the-sampler-reduces-usb-writes) ·
[Схема и инструкция на русском](usb-polling-ru.md) ·
[Storage map](../../../docs/router-runtime-map.md#storage-ownership-and-operating-modes)

The existing isolated-channel sampler keeps its five-minute schedule, SQLite
schema and retention. Its counter baselines and intervals stay durable on USB.
Service logs keep their existing paths. This release reserves no 120–150 MiB
log buffer.

![The channel sampler commits a batch to SQLite and publishes changed JSONL. A separate one-hour check keeps minute rows in RAM and saves a cumulative checkpoint twice.](../../../docs/assets/diagrams/ghostroute-usb-polling-en.png)

## What causes a write

| Source | Writes avoided | Records retained |
|---|---|---|
| Channel counters | A poll groups valid counter samples in one SQLite transaction instead of committing each separately. | Counter baselines, intervals and gaps |
| Channel availability | Repeating the available status or the same failure reason does not require another update. | Transitions and changes of failure reason |
| Channel D log reader | An idle cursor is refreshed once a day instead of every poll. | New records and the cursor advance together. An incomplete line waits for the next poll. |
| JSONL export | When the event set is unchanged, the exporter compares the private file line by line. An exact match avoids replacement. | New events, expiry or a mismatch trigger publication. |

For example, three successful channel counter samples now require one
commit for that batch. The log reader, failures and retention can require
additional transactions. Active traffic may still produce a full JSONL
replacement every five minutes. The separate transport observation history
stays in RAM by default. Publishing observation batches also replaces JSONL.
Keep that option off for readers that only understand intervals and gaps.

### Failure handling

1. A savepoint isolates a malformed sample. Other valid counters can be
   committed. A storage failure rolls back the batch transaction.
2. The exporter writes and syncs a temporary file before replacing the
   previous file atomically. If replacement fails, the next poll detects
   the mismatch and retries even if no new events arrived.
3. Interval and gap retention is eight days. SQLite reuses allocated pages.
   File size alone cannot tell you how many bytes reached the device.

The sampler takes a nonblocking lock on its own state. SQLite commits and
the JSONL sync can still wait on the same device as other services. An
export of a changed history writes the full retained window. Compare read
and write deltas, time waiting for I/O and publication timestamps across a
poll and a quiet window. The device counters include all users of the disk.

If sync or replacement fails and a read-only remount prevents cleanup,
the original error remains visible. A leftover `.isolated-channel-*` file
is evidence of an unfinished publication. Its timestamp alone cannot
identify the cause. Never promote it or concatenate it with the live export.
After recovery compare sample IDs and payloads against committed SQLite
rows. The next poll rebuilds a stale export from the database. Keep tests
off a suspect volume and follow the [offline recovery procedure](../../recovery-verification/docs/usb-replacement.md#active-filesystem-errors).

An unchanged timestamp on a quiet export is expected. Check poll times,
channel availability and gaps. Compare SQLite and JSONL between polls under
the sampler lock. Preserve the active database, log cursors and export.

## Release and rollback

Run `bash tests/run-traffic.sh --usb` locally. Before an approved update
verify that USB is writable, the existing sampler and cron entry match the
reviewed sources, and the original scripts have a private, verified backup.
Check DNS, managed requests, Console and the authenticated anyT gate before
and after. Keep schedules, services, profiles and working log paths unchanged.

Between polls, hold the sampler lock while installing the compatible store,
cursor reader and sampler in that order. Verify file owners, modes and
digests. Observe fresh counter timestamps at two successive polls, check gaps,
and compare exported records with SQLite using a consistent read-only view.
Compare bytes and operations on the same device over equivalent workloads.
Keep one-off reports and deployment fingerprints private.

On mismatched records, stalled polls or a failed service check, retain
the evidence and restore the verified original scripts in reverse order
under the same lock. Refuse to overwrite any unexpected version. Preserve
the database, cursor positions and JSONL file. Verify the next scheduled poll
and repeat the service checks. Database recovery is a separate operation.

## Optional hour of device counters

The sampler runs independently of the observer. The observer reads block
device counters for all services including log rotation. Compare similar
hours on the same drive, noting rotations and event volume. Track host
bytes written, completed writes, read volume, errors and minimum available
memory. These counters cannot tell you the remaining life of flash memory.

| Storage | Contents | After a reboot |
|---|---|---|
| USB in normal mode | SQLite database, log positions and JSONL | Committed history within the retention period |
| Observer RAM | Minute deltas and current report | Lost unless saved on the control machine |
| Observer USB | One cumulative checkpoint in `/opt/.ghostroute-io-v1` | Last confirmed aggregate only. It contains no minute history, domain names or client addresses. |

Use `modules/traffic-observatory/bin/traffic-usb-io` from the control host.
Capture `capacity` and `snapshot` before and after the hour. Save any prior
report and checkpoint before replacing a stopped observer. With permission,
use `watch-hour` separately from the traffic lab. It requires 192 MiB
available at start, stops below 128 MiB or above 24 MiB peak observer RSS
and refuses swap or unsafe storage. It collects minute deltas
in RAM. It targets minutes 30 and 60 for the two cumulative anonymous
checkpoints, with at least 1800 seconds between attempts. A busy device,
blocked tasks or a load average of 4 or above defer
the next attempt for at least 30 seconds. The observer may start its final
attempt up to 90 seconds after the hour without adding extra samples.
It syncs the temporary checkpoint, replaces the previous file and syncs the
directory. A checkpoint cannot reconstruct missing intervals. Check the
actual mounts during temporary recovery. Use `watch-stop` to stop only the
observer. It leaves the sampler in place.

Save `watch-report` and `watch-check` at each half-hour before the next
checkpoint replaces the first. Verify each pair with `watch-audit`. Run
`watch-review REPORT CHECKPOINT BEFORE AFTER CAPACITY_BEFORE CAPACITY_AFTER`
on the local files. A complete hour has two confirmations, 60 matching
minutes, zero `remaining_slots` and an empty `issues` list. It returns `diagnostic` and exit
code 1 because a day has not been assessed. Totals cover all services on the
device. Checkpoint size alone cannot establish flash wear or archive savings.

## Implementation

[Sampler and exporter](../router/isolated-channel-snapshot.py) ·
[SQLite transactions](../lib/isolated_channel_store.py) ·
[Channel D cursor](../lib/channel_d_spool.py) ·
[Observer](../router/usb-io-watch.py) ·
[Checkpoint writer](../router/lan-ram-usb.py) ·
[Fixture tests](../../../tests/run-traffic.sh)
