# Traffic Intelligence release quality

[Русский](release-quality-ru.md) · [Release plan](traffic-intelligence-production-plan.md) · [ADR 0013](adr/0013-release-quality.md)

![Five-minute router observations feed independent VPS checks and private Console and CLI views](assets/diagrams/traffic-release-quality.png)

## How to read the result

On desktop open **Traffic → Release Quality**. On a phone use **Traffic**. The notice stays visible with history collapsed. Expand **Coverage and history** for component versions, the latest measured percentages and trends. The scope is the whole network, independent of page filters. Browser language selects the Russian or English text.

| Check | Numerator and denominator | Minimum | Interpretation |
| --- | --- | --- | --- |
| Integrity | Primary polls with matching receipts, source rows, directions and totals | 9 of 9 | A skipped optional DNS reader can reduce coverage while the primary poll stays valid. |
| Domains | H confirmed name bytes / F verified sampled flow bytes | 45% | DNS or a verified stream name. The longer term objective is 60%. DNS alone has a separate advisory target of 80%. |
| Applications | A confirmed client catalog bytes / H | 80% | The longer term objective is 90%. Shared infrastructure, background and gaps account for the remainder of H. |
| Applications of total | A / F | 36% | The two minima imply this threshold. The longer term objective is 54%. |

F excludes WAN counters and diagnostic estimates. H excludes IP hints and consensus over ambiguous names. An app estimate cannot supply a missing name. Types and their confidence are separate. A zero denominator is unavailable. Use byte comparisons before rounding. A displayed percentage can round up to a threshold while the check still fails.

**Overall** requires integrity, both independent minima, known worker and reader revisions and a fresh independent window. The [live input check](traffic-quality.md#release-decision) validates the current checkout and sampler proof. The worker adds activation and history checks. Require both before promotion. Every application catalog update also requires explicit manual approval. A pass has no side effects.

- `pass` meets the applicable criteria. `below_minimum` identifies the stage to investigate.
- `insufficient` includes quiet periods, warm-up, clipped or irregular polls and delayed measurements. Each of three consecutive groups of three polls needs at least 10 MiB. Poll spacing is five minutes with 30 seconds of tolerance. A hit at 1,200 rows or at least 2,400 rows blocks qualification.
- `unavailable` means missing proof, unknown revision or an expired source. `invalid` means conflicting evidence. Inspect sample identities, timestamps and byte conservation first.
- Check **both** generation and observation ages. More than ten minutes prevents a current pass. After 45 minutes the view is stale. A successful full run counts toward its scheduled interval. Inspect [stage timings and actual rest](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence) before diagnosing an outage. A failed generation shows the prior report with an explicit failure. A legacy installation has no quality history until the new worker publishes.

### Observed flows and verified polls

**Observed flows** adds two disjoint sets of five-minute polls over the last
24 hours. One set contains verified polls. The other contains polls where the
router measured every input but retained only the 2,400 largest groups. The
card shows the number of observed intervals out of 288 and the most recent
one in UTC. Missing intervals contribute no estimate. These sampled flows
can overlap WAN, proxy and device counters. Never add those counters here.

For example, a poll with 990 KB of detail, 10 KB of omitted groups and 450 KB
of confirmed domains contributes 1,000 KB to observed volume. Its confirmed
share is 45%. Applications still use confirmed domain bytes as their base.
The omitted 10 KB has no direction, client, domain or app. The latest detail
rates cover retained rows only. **Named traffic**, release trends and catalog
review keep using complete polls. A clipped interval cannot qualify a release.

The reader checks the status on both sides of the export. It requires the
latest timestamp, a single bounded interval, unique sample IDs, matching
directions and a positive tail. A truncated input, missing proof or failed
reader leaves a gap. The worker reconciles the receipt with the facts before
saving the aggregate. The opportunity report keeps its original timestamp
during clipping and resumes on a complete successor. A missing historical
tail cannot be reconstructed. See [the module](../modules/traffic-intelligence/README.md#volume)
for deployment and rollback.

### Application coverage within the catalog's scope

**Excluding background and shared infrastructure** is an additional reading in
Console and the release quality CLI. Traffic Intelligence divides confirmed
application bytes by those same bytes plus the unresolved catalog gap.
For example, 40 application bytes, 10 unresolved bytes and 50 confirmed
background or shared bytes give 80% in scope and 40% of all named bytes.
The release check still uses the latter. The catalog and traffic labels stay
unchanged.

The current reading requires a fresh, matching pair of reports with nine
reconciled polls. History uses sums of bytes across the available polls in
each period. Always check completeness. A missing partition, inconsistent
total or empty denominator leaves this metric unavailable.

### Comparing recent and detailed results

Check the [paired publication audit](../modules/traffic-intelligence/README.md#private-catalog-review)
before attributing a gain to a catalog. Measure the catalog change on identical
facts with the name stage held fixed. The two paths can have different DNS
history. When a valid pinned name conflicts with the original client's
answer at connection start, the reader records ambiguity without a DNS link
or a consensus set. The ledger keeps that veto for the same measurement and
stream when the answer expires. No name or app is credited. A later lookup
or another client's answer cannot veto the original pin. This protection
requires an observed conflict. It cannot reconstruct expired evidence.

## History and warnings

The existing VPS watcher checks for a pair every minute. A generation is identified by its UTC timestamp. The sampler timestamp and count prove the five-minute slot. Each slot has a single owner even across releases. A verified correction to the same timestamp and versions can replace it within seven days. The first Moscow hour accepts complete prior-day groups only into empty slots. They cannot qualify the current day. Missing samples stay missing. Low-volume bytes remain visible but low-volume windows cannot teach the baseline.

The 24-hour chart contains individual verified polls. Longer views group by Moscow date and component versions. The detailed archive is bounded by seven days and 672 generations. Older verified totals are folded into compact daily counts through 90 Moscow dates including today. The 7, 14, 30 and 90 day summaries use sums of bytes. Compare the observed poll count with the requested interval. Calendar days can be partial. Retention advances on each new publication. The CLI comparison uses the retained history of each release with matching reader and policy versions. A traffic mix change can move these numbers. Use a paired replay to establish the effect of catalog changes.

For each metric the worker selects the closest eligible window within 15 minutes of the same time on each of the previous seven days. A median needs three distinct days under the same policy. A fall of 10 percentage points raises a warning and 20 raises a critical notice. A second non-overlapping window confirms it. Two independent recovered windows clear it. A shift of at least 20 points in UDP or infrastructure share is marked separately. Check large streams and calls as possible causes. There is no automatic traffic or catalog change. Integrity errors appear immediately. Router resource readings require separate health evidence. An absent USB or memory reading has no implied value.

### Reading the charts

The rolling 24-hour view has 288 expected five-minute slots. Calendar views count elapsed slots including today. Completeness uses verified slots. The 24-hour activity graph shows each generation’s verified fraction of nine primary polls. Longer activity graphs show the entire day’s completeness, maximum processing duration and minimum optional collector completion across its own nine-slot windows. Unknown bytes have no verified name. Shared infrastructure and CDN bytes have a verified name without a confirmed client app. Both shares use F. Type coverage is diagnostic. Confirmed, tentative and unclassified type bytes must sum to F.

A new generation can arrive every five minutes. The worker retains seven days of verified slots and eligible comparison windows, with one endpoint at the seven-day boundary. The **separate** detailed archive keeps one report per quarter hour, up to 672. The compact history retains 90 dates and up to 672 events. Release history shows live observations grouped by revision. Activation time appears only when the watcher recorded it. A previous revision is a rollback candidate. Verify it independently before choosing it. A gap or a dash means evidence is missing. Older reports acquire new fields only after a new publication.

Regression peers must also match the collector revision. A difference within one percentage point of the median is stable, otherwise the sign shows the direction until a drop is confirmed. Coverage alerts show first and last detections, ignoring overlapping windows. Two eligible generations more than a second slower than the historical median trigger a warning. A duration over 45 seconds is critical. A watcher timeout remains a failed update. One skipped optional observation raises a warning and two or more in one window raise a critical notice. Missing readings cannot clear a prior alert. Check current health separately before attributing a skip to hardware. No warning changes the router or sends an external notification.

The last check belongs to each activation. `observed` means both revisions have at least one independently verified window under a compatible policy and collector. `insufficient` means the displayed differences lack that proof. `unavailable` means the pair cannot be compared, including when a revision combines inconsistent component fingerprints. Only paired replay on the same facts can isolate a catalog effect. The shared history retains numeric byte counters, times, revisions and bounded diagnostic fields. It omits sample identities and destination details.

### Primary observation hour

The optional DNS + TLS collector supplies the main five-minute feed for
[one hour](../modules/traffic-observatory/docs/guarded-dns.md#native-primary-day).
Desktop, mobile and CLI status use the same Traffic Intelligence projection.
The marker never changes counters, coverage thresholds or the application catalog.
Ordinary and experimental observations remain in history. Compare the traffic
mix and the volume excluding the largest poll. Consecutive hours may contain
different flows.

The trusted controller atomically replaces a private (0600) file
`traffic-types/native-hour.json` next to the quality report. Version 1 accepts
`revision` (7–12 hex digits), `first` and `checkedAt` (epoch milliseconds),
`version`, `outcome` (open, finished or interrupted), `verified`, `dnsPartial`
and `tlsPartial`. Count a poll once after matching the router log to a verified
receipt for the closing boundary. Count partial observations per source within
that subset. Only attest to restoration after checking the original hashes.
After ten minutes without a check or at expiry, an open window awaits verification.
The marker expires 24 hours after the planned end. An absent or invalid marker
leaves the normal report available. No raw leases or destination names belong here.

## Operator commands

For a display-only upgrade, the versioned reader can run independently
from the pinned analyzer. Where installed on the VPS, replace
`node bin/release-quality.mjs` below with
`/opt/ghostroute-traffic-intelligence/quality-reader/run`.
This one-shot command reads the same reports without network access or
write access to the data. It refuses to run after an analyzer change.
Use the worker's CLI after a full analyzer upgrade.

Run in the existing worker from its working directory. Use `--dir <private-output-directory>` against a local copy. Select `--lang ru` or `--lang en` for text or `--json` for versioned output.

```sh
node bin/release-quality.mjs status
node bin/release-quality.mjs history --days 14 --json
node bin/release-quality.mjs history --days 30
node bin/release-quality.mjs history --days 90
node bin/release-quality.mjs regressions
node bin/release-quality.mjs compare --before <previous-revision> --after <current-revision>
```

Replace the revision placeholders with the full reported revisions. Exit 1 indicates an old or failed source, a nonpassing status or an active regression for the corresponding command. Exit 2 indicates unavailable input, incomparable versions or invalid arguments. Exit 0 for history or comparison only confirms a readable current report. Health checks still measure availability independently. See [testing](testing.md), [activation and rollback](deployment-and-rollback.md) and [the data contract](traffic-types.md).
