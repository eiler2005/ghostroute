# Experimental USB write reduction

The existing isolated-channel sampler keeps its five-minute schedule, SQLite
schema and retention. Its counter baselines and intervals stay durable on USB.
One poll groups valid counter samples in a transaction. A savepoint isolates
a malformed sample, while a storage failure rolls back the poll transaction.
Status updates occur on transitions. The completed stream log reader commits
its cursor with the accepted records and refreshes a quiet cursor daily.

The exporter compares an unchanged event set with the private JSONL file
line by line. An exact match avoids replacement. New records, expiry or
enabled observation batches trigger publication. An interrupted replacement
is retried on the next poll even if no new rows arrived. A separate local
observation history stays in RAM by default. Keep its publication flag off
for readers that only understand interval and gap records.

## Release and rollback

Run `bash tests/run-traffic.sh --usb` locally. Before an approved update
verify that USB is writable, the existing sampler and cron entry match the
reviewed sources, and the original scripts have a private, verified backup.
Check DNS, managed requests, Console and the authenticated anyT gate before
and after. Keep schedules, services, profiles and working log paths unchanged.

Between polls, hold the sampler lock while installing the compatible store,
cursor reader and sampler in that order. Verify file owners, modes and
digests. Observe fresh counter timestamps at successive polls, check gaps,
and compare exported records with SQLite using a consistent read-only view.
Compare bytes and operations on the same device over equivalent workloads.
Keep one-off reports and deployment fingerprints private.

On mismatched records, stalled polls or a failed service check, retain
the evidence and restore the verified original scripts in reverse order
under the same lock. Refuse to overwrite any unexpected version. Preserve
the database, cursor positions and JSONL file. Verify the next scheduled poll
and repeat the service checks. Database recovery is a separate operation.

## Optional hour of device counters

Use `modules/traffic-observatory/bin/traffic-usb-io` from the control host.
Capture `capacity` and `snapshot` before and after the hour. Save any prior
report and checkpoint before replacing a stopped observer. With permission,
use `watch-hour` on its own. It requires 192 MiB available at start, stops
below 128 MiB and refuses swap or unsafe storage. It collects minute deltas
in RAM and writes cumulative anonymous checkpoints at least 30 minutes
apart. A busy device can defer the final attempt for up to 90 seconds
after the hour. Use `watch-stop` to request an early stop.

Save `watch-report` and `watch-check` at each half-hour before the next
checkpoint replaces the first. Verify each pair with `watch-audit`. Run
`watch-review REPORT CHECKPOINT BEFORE AFTER CAPACITY_BEFORE CAPACITY_AFTER`
on the local files. A complete hour has two confirmations, 60 matching
minutes, no remaining slots and no issues. It returns `diagnostic` and exit
code 1 because a day has not been assessed. Totals cover all services on the
device. Checkpoint size alone cannot establish flash wear or archive savings.
