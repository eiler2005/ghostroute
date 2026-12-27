# Tests

The test layer covers safe parser/renderer/reporting behavior. It does not emulate the ASUS/Merlin runtime.

## Current Runtime Contract

Docs and health tests should assume the current production policy:

```text
br0 TCP     -> STEALTH_DOMAINS / VPN_STATIC_NETS -> nat REDIRECT :<lan-redirect-port> -> sing-box -> Reality
br0 UDP/443 -> STEALTH_DOMAINS / VPN_STATIC_NETS -> DROP, forcing TCP fallback
OUTPUT      -> main routing by default; explicit proxy only for router-local diagnostics
wgs1 / wgc1 -> disabled in steady state, retained only for approved cold fallback
```

Legacy expectations such as `br0 -> RC_VPN_ROUTE`, `OUTPUT -> RC_VPN_ROUTE`, or per-domain `@wgc1` DNS upstreams are not the normal state anymore.

## What Tests Cover

The [repository coverage gate](../docs/testing.md#code-coverage) runs
`./tests/run-code-coverage.sh` and `./tests/run-native-coverage.sh`.
The 80% floor is independent of traffic recognition and the number of cases.
The second command enforces separate thresholds for the Ruby accounting
libraries, Go channel statistics and C DNS sample. Its history test checks
all nine channel labels, overlapping detail, a repeated midnight baseline
and counter resets. Run `ruby tests/test-traffic-channel-history.rb` in isolation.
For a focused check of the home page and per-channel client history use
`npm --prefix modules/ghostroute-console/app run test:e2e:gui -- --grep 'Channel app history|home separates ranked'`.
Check every supported event lane and both counter-only examples in desktop
Chromium, mobile Chromium and iPhone WebKit. A measured destination attached
to the right device can have bytes. A connection event can only have a count.

### Traffic layer gates

| Gate | Command | Defects caught |
|---|---|---|
| Accounting | `./tests/run-traffic.sh --accounting` | WAN and local forwarding separation, hairpins, observer startup, tuple reuse, directional resets, replay, gaps and route sums |
| DNS | `./tests/run-traffic.sh --dns` | Plain and numbered query logs, aliases, rotation, cross-poll context and connection identity |
| USB traffic storage | `./tests/run-traffic.sh --usb` | Offline channel transport, replay and spooling, RAM limits, USB counters and the write observer |
| Traffic Intelligence | `./tests/run-traffic.sh --intelligence` | Independent Node and in-memory SQLite tests for client volumes, dates, daily WAN/LAN, naming, applications, confidence, history and the rolling report |
| Traffic evidence | `./tests/run-traffic.sh --coverage` | Runs Intelligence first, then checks the v3 exporter, catalog boundaries, release thresholds and evidence quality across modules |
| [Release Quality](../docs/release-quality.md) | `./tests/run-traffic.sh --release-quality` | Separate offline suite for receipts, independent gates, revision changes, 90-day history, CLI, alerts and recovery. Included in `--all` |
| Traffic Intelligence code coverage | `./tests/run-traffic.sh --code-coverage` | V8 line, branch and function coverage of the data library across module, evidence and Console integration tests. Requires Console dependencies |
| Router lab | `./tests/run-traffic.sh --lab` | Synthetic classifier conflicts, stable hardware counters, SQLite snapshots, memory guards, isolation, slot timing, DNS lifetime limits, FC pairing, classifier provenance, process joins, five quality ratios and bundle validation |
| Collection | `./tests/run-traffic.sh --collection` | Router cadence/read-only boundary, DNS cursor replay/rotation/incomplete lines, bounded catch-up after skipped polls, source timestamps and source JSON/counter contracts |
| Console integration | `./tests/run-traffic.sh --data` | SQLite ingestion, reporting, prepared windows, client and channel contracts and rendering models |
| GUI/API | `./tests/run-traffic.sh --gui` | Seeded desktop/mobile/iPhone rendering, API-to-card parity, filters and selected-client DNS/application separation |

Run the smallest relevant layer first. Collection includes Accounting and DNS.
Accounting exercises partial event handoffs, residual byte conservation and
the 288-slot threshold. The lab tests cover pressure, retry and resume timing,
loss of optional readers, new UDP identity checks, TLS continuations and
QUIC retransmissions. Check that the short trial ends on snapshot five,
skips the log and optional probes, and preserves the original schedule.
Check that a pending final snapshot cannot masquerade as a skipped slot.
DNS tests exercise renewal, tied TTLs, stale logs and fractional timestamps. Accounting
follows verified hosts across early stops and rejects identity changes,
counter resets and missing handoffs. Coverage checks service-specific suffixes, ambiguous
addresses and the negative cases that must keep their bytes unassigned.
`./tests/run-traffic.sh --all` runs Collection, Coverage, Data and GUI in that
order. It stops on the first failure. Collection and Coverage run in
`run-fast.sh`. The data gate is used by `run-console.sh --fast`.

Collection includes the offline lab fixtures. The full-DPI native check
runs on the target architecture with synthetic input during the explicit
[RAM pilot](../modules/traffic-observatory/docs/traffic-lab.md) installation.
The offline tests require neither native wheels nor access to the router.

- Accounting runs the real shell sampler against synthetic connection dumps.
  `test-lan-client-intervals.py` checks large counters, tuple reuse, missing
  IDs, lease formats and changes, new and closed flows, replay, name conflicts
  and expiry of the rolling day. A valid idle baseline can still receive
  short flows. A truncated file cannot.
- [Traffic Intelligence](../modules/traffic-intelligence/tests/) runs `client-day.test.mjs` against synthetic report fixtures.
  It checks client totals, unnamed bytes, background exclusions, malformed
  reports and the distinction between no data and zero measured bytes.
  `pilot-summary.test.mjs` checks the allowlist of aggregate fields, revision,
  timestamp, interval bounds and byte reconciliation before journal export.
  Coverage also checks background exclusions for shared and individual names.
  Separate fixtures verify that consensus can add app bytes only within
  the shared residual, never increase DNS coverage or leak a candidate
  list through the anonymous journal.
- Lab checks the separate rolling set of short samples, including jitter,
  missed slots and the 288-slot cap. A full ring of short probes cannot
  establish a day of continuous traffic capture.
  The CLI tests distinguish scheduler publications from observed duration.
  The fixed 20-minute trial checks schedule alignment, delayed snapshots,
  gaps, replay rejection and removal of private fields in the saved result.
  Sampler tests cover an early packet-reader flush while kernel events remain
  active. The Linux trial also checks shared interpreter pages, isolated
  environments, lock descriptor cleanup, fork failure and hung reader reaping.
  A failed optional launch must preserve output from already active processes.
  DNS fixtures simulate address reuse between batches, expired and duplicate
  leases, a skipped reader and stale generation markers at publication and read.
  The independent TTL experiment checks which names were active at connection
  start, including zero TTL, ties, expired alternatives, subsequent lookups,
  bounded history and the per-peer work limit. It never writes a flow label.
  TLS fixtures cover terminal key shares and PSK binders, record boundaries,
  concealed extensions and malformed lengths.
  A synthetic kernel NEW packet exercises numeric port matching and
  UDP length accounting. Worker fixtures exercise concurrent event draining,
  large pipe writes, oversized replies, timeout, overflow and late tuple reuse.
  Host-reader fixtures verify anonymous loss counters
  and interrupt the proxy lookup after both valid and rejected wire batches.
- A failed optional join after a complete counter dump must retain the
  measured delta and reject partial names and legacy DNS fallback. Accounting
  and `test-traffic-evidence-v3.sh` exercise both ends of this contract.

The offline coverage suite includes Traffic Intelligence fixtures for
name evidence, type confidence, byte conservation, paired input, atomic
publication, retention and freshness. The seeded Console suite checks the
[diagnostic card](../docs/traffic-types.md) independently of page filters.

The separate **live release check** is `./tests/run-traffic.sh --quality`.
It reads current router evidence and requires exact byte accounting and at least
45% destination coverage and 80% catalog coverage among named bytes. It never runs in offline CI. See the [release criteria](../docs/traffic-quality.md)
for denominators, window size, prerequisites and failure handling.

`test-traffic-byte-accounting.py` runs a synthetic sequence through the shell
sampler and both Ruby reports. It compares each direction against independent
expected increments, including a delta over 4 GiB. `test-traffic-quality.mjs`
generates real v3 reports from synthetic raw evidence. It checks the exact
boundary, a one-byte shortfall, weighting, shared names, missing links,
cross-client evidence, duplicate identities and stale or partial windows.
Busy-poll fixtures retain all 1,500 groups, flag a 2,401st group, check
both saturation boundaries and preserve bytes when route lookups reach
their own cap. A truncated conntrack fixture verifies the gap, baseline
reset and first subsequent delta. Cadence tests check RAM, both load
averages and the time budget for extra DNS batches. UDP diagnostics check
same-client answers, concentration and the unchanged flow denominator.
Route fixtures put two LAN policies on the same destination, check the UDP
drop and TCP fallback separately, preserve inbound direction and reject
unscoped or portless observations as UDP exit evidence.
The stream tests cover name retention, conflicting timestamps, shared domains,
equal-size concurrent streams and cross-client attribution on four simultaneous
transfers to one address. Check the original client, upload, download, name
and family for every poll. Catalog tests check every suffix, nested service
rules, weak prefixes and service-only rows. The host fixtures
exercise the TLS filter, malformed records and proxy process boundaries.
Replay selected TCP and UDP TPROXY entries with both matching and conflicting
transports, repeated IDs and rewritten resolver destinations. DNS fixtures
reject grouped connections, stale or invalid start hints and tampered app
consensus, retaining the original flow volume.
QUIC tests check v1 and v2 datagram selection across ports, public derivation,
the variable QUIC bit, ACK ranges, ECN counters, invalid lengths, out-of-order
fragments, tuple isolation, overlap and expiry. Install Python `cryptography`
and OpenSSL for the
independent authenticated packet writer and corruption checks. A skipped
writer test leaves the optional reader unqualified for release. DNS tests
cover relative and absolute lease clocks, ownership changes, CNAME chains,
zero TTLs, duplicate records and simultaneous transactions through different
resolvers. The SQLite replay tests check that a refreshed or rejected name
cannot leave duplicate or obsolete proof for the same flow. The [history tests](../modules/ghostroute-console/docs/traffic-coverage-history.md)
check byte weighting and retention gaps in a read-only database.
SQLite tests follow partial app bytes through five levels. The client tests
check two devices sharing a display name and independent app/domain filters.
The v3 fixtures compare deduplicated detail with overlapping counter intervals.
The SQLite cases include an IP-only sample larger than its device total.
The browser suite checks the three measurements, the overlap warning and
their stability while drilling into an app and filtering its domains.
The GUI gate runs the full seeded functional suite. CI smoke uses the smaller
selection below. Production source freshness and browser
delivery/performance still require the separate post-deployment gates.

The overnight data fixture deliberately combines gigabyte counters with smaller
measured domain/provider rows. It asserts preserved detail and exact totals, without
requiring partial application evidence to equal all bytes. GUI tests compare actual
prepared API rankings with visible cards. Passing one layer cannot stand in for another.

#### Acceptance order and failure ownership

```mermaid
flowchart LR
  A[Router collection fixtures] --> B[SQLite facts and byte reconciliation]
  B --> C[Prepared windows and API payloads]
  C --> D[Seeded desktop and mobile GUI]
  D --> Q{Live accounting, data sufficiency and both coverage checks}
  Q -->|Pass| E[Release and production source verification]
  Q -->|Fail or missing| H[Hold release]
  E --> F[Live performance and public WebKit delivery]
```

| Layer | Evidence required before proceeding | Where to fix a failure |
|---|---|---|
| 1. Collection | Read-only routing boundary; successful sampler status; original event timestamps; no DNS replay after polling/rotation; new records append without rewriting quiet history; hourly/safety-ceiling compaction preserves the retained records | Router reader, cursor, cadence or bounded storage helper. A load/lock skip is partial coverage, not a successful zero-byte sample |
| 2. Facts and storage | Exact counter bytes and stable client/channel identities; no overlap/double counting; correct midnight windows; volume, destination detail and DNS interest remain separate | Normalization, fact ownership or SQLite aggregation. Never scale sparse app/DNS observations to fill a counter gap |
| 3. Prepared/API | Prepared rankings count named destinations and catalog matches while retaining IP-only bytes in the denominator; sums and residuals reconcile within their own scope; repeated imports do not duplicate bytes; cache invalidation notices external commits, local writes and DDL | Prepared-window builder, API selector or cache versioning. An empty ranking with existing eligible detail is a data failure |
| 4. GUI | Local seeded database and production build; API/card parity; filters, selection and pagination; distinct byte/DNS displays; applied mobile CSS and reachable controls on desktop/mobile/iPhone | Rendering, filtering or delivery. A screenshot cannot establish collection correctness |
| 5. Production data | A completed real full collection; expected sources present without blocking errors; `verify:post-deploy`, `verify:aggregates` and `verify:timezone` pass against the deployed data | Deployed reader/access gate, ingestion or aggregation. Retain private diagnostics and resolve this before interpreting browser results |
| 6. Production browser/performance | Live response budgets; public no-port HTTPS in Chromium and iPhone/WebKit; mobile first paint, Live summary and inline traffic detail work | Query/render/delivery path. Keep timing failures distinct from missing data or attribution gaps |

The live quality check precedes release and stage 5.
Layers 2 and 3 run together under `--data`; API-to-card assertions also run under
`--gui`. Layers 5 and 6 are explicit live checks, not part of a fixture run.
Ranking screenshots capture the checked cards rather than an unbounded full page,
so high-density iPhone/WebKit captures do not exceed browser image-size limits.
Run the module npm verification commands from the app directory with the intended
database selected; seeded verification must never be mistaken for production evidence.
Live browser/performance setup and commands belong to the
[Console runbook](../modules/ghostroute-console/README.md).

The collection gate includes `test-traffic-measurement-core.py` for the shared
cross-channel volume builder and `test-traffic-evidence-cadence.py` for read-only
counter readers. `test-lan-accounting.py` simulates the maintenance owner's
mangle table, including an existing installation, repeated refresh, errors,
fallback and rollback without resetting accumulated bytes.
`test-lan-flow-events.py` decodes synthetic kernel messages
and exercises one-shot handoff, tuple reuse, counter width, crash recovery
and polling fallback with the actual shell sampler. A repeated event
invalidates its own tuple and must leave the following tuple readable
on both GNU and firmware awk. The identity-dump tests
reject partial data and verify the start survives only a continuous tuple.
`test-dns-query-snapshot.sh` covers cache hits, interleaved requesters and
CNAME chains across a cursor boundary. `test-traffic-evidence-v3.sh` compares
20- and 21-field inputs, query timing, conflicting names and stable route,
byte and replay identifiers. Run the DNS forensics and managed-domain policy
fixtures before switching the resolver log format.

Traffic Intelligence `application-coverage.test.mjs` distinguishes coverage of all sampled
bytes from coverage of named bytes. It checks catalog suffix boundaries,
conflicting names, separate estimates and duplicate facts.
`overnight-detail.test.mjs` and `dashboard-view.test.mjs` guard against
counting an IP provider as a named service in prepared and fallback rankings.

Console unit tests include `dashboard-volume-contract.test.mjs`:
all-channel totals survive a narrower router summary, more than 200 clients,
overlapping destination detail and registry channel hints. The seeded GUI gate
also runs `dashboard-volume.spec.ts` on desktop, mobile and iPhone. It compares
the Dashboard KPI, every client API page, channel totals and the daily chart,
and checks that the chart area ends at the last observation. The seed includes
an inventory hint arriving after prepared accounting to catch read-time identity
merges that would lose bytes. Aggregate and post-deployment verification share
the exact same-scope volume contract; partial destination coverage is checked
separately and is never scaled to the total.

Start production acceptance after the initial full collection has completed.
Keep failed timing evidence from startup/ingestion contention, then repeat after
that known overlap has ended; do not disable normal collectors, relax budgets or
reuse an earlier release's green result to obtain acceptance.

For a bug fix, add a reproducing case at the earliest failing layer and then verify
the downstream layers affected by the change. In particular, a collection fix needs
source fixtures and data reconciliation before GUI review. A cache/performance fix
must preserve visibility of newly committed data, not merely serve stale cached rows.

### Fast checks

```bash
./tests/run-fast.sh
```

This is the default local and CI gate. It runs shell syntax checks, the
repo secret scan, fixture/static tests, Console JSON contracts, Console unit
tests, and a production build. It does not run Playwright.

The fast runner includes the public documentation and port checks,
probe availability, supervisor recovery, deployment failure fixtures and
configuration validation before replacement. The Console fast runner adds
source synchronization, rollback, channel inventory, mobile styles and
traffic-history reset fixtures. New offline tests belong in the nearest
runner. Document manual prerequisites for tests that need external artifacts.

`python3 tests/test-runner-coverage.py` checks the paths of `test-*.py`,
`test-*.sh`, `test-*.rb` and `test_*.py` files directly under `tests/` and
`modules/*/tests/`. It follows named shell invocations, the Console fixture
loop and module unittest discovery. The checker recognizes standalone
`-I`, `-S` and `-B` options on direct Python 3 invocations such as those in
`./tests/run-traffic.sh --tcp-shadow`. Keep the isolation flags in place.
For a manual test, add its repository-root
command and rationale under a `### Manual …` heading here. This checks how a
test is invoked. The runner must still be exercised to prove it passes.

Console checks are connected through the root bridge:

```bash
./tests/run-console.sh --fast
```

The channel inventory and reset fixtures import extensionless Python tools
with `exec_module`. Run them with the Python version selected in CI when
changing the loader or the exporter.

The bridge keeps the root test layer as the orchestrator while
`modules/ghostroute-console/app` remains the owner of npm scripts, Playwright
configuration, seeded GUI data and Console fixtures.

### DNS routing and resolver startup

The fast runner includes these offline checks. Run them individually from the
repository root when changing DNS policy.

```bash
sh tests/test-autodiscovered-lan-ipset.sh
python3 modules/dns-catalog-intelligence/tests/test-auto-domain-boundaries.py
bash tests/test-managed-domain-policy-static.sh
bash tests/test-dns-policy-split-static.sh
python3 modules/ghostroute-health-monitor/tests/test-dns-policy-probe.py
python3 tests/test-dnscrypt-cold-start.py
```

The last command checks the rendered DoH settings with Python 3.11 or newer.
For a process-level test, supply a local dnscrypt-proxy binary and OpenSSL
with `req -addext` support.

```bash
python3 tests/test-dnscrypt-cold-start.py --binary /path/to/dnscrypt-proxy
```

This test uses temporary loopback sockets, a test-only trust root and three
synthetic resolver entries. It expects a DNS answer over authenticated HTTPS
through SOCKS while the UDP and TCP bootstrap listeners remain unused.
The fixture disables the connectivity probe and system resolver. Signed
catalog refresh, production tunnel startup and recovery on the router need
separate checks. See [DNS operations](../docs/dns-policy.md#checking-the-managed-dns-path).

### Console data and GUI checks

[Console testing and release acceptance](../modules/ghostroute-console/docs/testing.md)
describes the path from prepared data to server-rendered pages and API outputs.
Use the Console bridge to exercise these layers independently.

| Root command | Module script | Coverage |
|---|---|---|
| `./tests/run-console.sh --data` | `test:data` | Node fixtures, synthetic SQLite, aggregates, server selectors and timing of prepared Dashboard reads |
| `./tests/run-console.sh --gui` | `test:gui` | Seeded functional Playwright checks and separate performance budgets |
| `./tests/run-console.sh --all` | `test:gui:all` | Both stages in order |

The traffic bridge retains narrower selections. `run-traffic.sh --data`
runs the Node tests and `run-traffic.sh --gui` runs functional browser checks.
Production collection and public delivery require a separate release run.

### Console smoke

After installing the app dependencies, install both Playwright engines once.
The desktop and mobile projects use Chromium. The iPhone project uses WebKit.

```bash
npm --prefix modules/ghostroute-console/app exec -- playwright install chromium webkit
./tests/run-smoke.sh
```

The smoke runner calls `test:e2e:smoke`. It seeds a local GUI database, builds
the app and selects `smoke.spec.ts` and `dashboard-volume.spec.ts` across the
three projects. The CI smoke job installs both engines with system dependencies.

Equivalent explicit bridge command:

```bash
./tests/run-console.sh --smoke
```

### Performance checks

```bash
./tests/run-performance.sh
```

This runs browser and HTTP budgets through `./tests/run-console.sh --perf`.
The default `run-all.sh` excludes this suite. The database read benchmark
belongs to `run-console.sh --data` and runs without a browser.

### Compatibility wrapper

```bash
./tests/run-all.sh
./tests/run-all.sh --full
```

`run-all.sh` runs fast checks plus Console smoke by default or with `--smoke`.
`--full` runs fast checks followed by `test:e2e:gui` against the seeded database
and standalone production build. It selects the two smoke specs plus
`budget-window.spec.ts`, `mobile-traffic.spec.ts` and
`universal-measurement.spec.ts`. To run those five specs alone, use
`./tests/run-traffic.sh --gui`. Both selections exclude the performance suite
and `public-delivery.spec.ts`. Public delivery needs a separate live environment.

For the complete module-owned Console local gate, use:

```bash
./tests/run-console.sh --all
```

### Manual Home Reality fixture

`test-home-reality-ingress-hybrid.py` needs a reviewed, locally executable
patched sing-box binary supplied by the operator. Run it manually from the
repository root after setting up Go and OpenSSL. Set `GO_BIN` or `OPENSSL_BIN`
if the corresponding tool is outside the search path.

```bash
python3 tests/test-home-reality-ingress-hybrid.py /path/to/patched/sing-box
```

The test builds a temporary cover server and exercises hybrid and classical
handshakes on loopback. Neither CI nor the standard runners supply this binary.

The midnight traffic fixture supplies every counter and an empty metadata
file. It uses Moscow time to match the explicit offsets of its samples,
disables operator profile discovery and fails if a child tries SSH.
Run `bash tests/test-traffic-summary-midnight.sh` without operator credentials.

### Manual isolated channel accounting fixtures

The coverage gate runs this group through `./tests/run-traffic.sh --usb`.
Use the individual commands below to isolate a failure after an adapter
or accounting change. These component tests exercise optional activation and per-channel
counter implementations in isolation. Activation tests use temporary trees
and mocked service commands. The shared collection runner covers the evidence
contract and the Channel D cursor, rotation and truncation checks on every run.

```bash
python3 modules/traffic-observatory/tests/test_activate_anyt_stats.py
python3 modules/traffic-observatory/tests/test_activate_snell_stats.py
python3 modules/traffic-observatory/tests/test_amn_counters.py
python3 modules/traffic-observatory/tests/test_channel_d_log.py
python3 modules/traffic-observatory/tests/test_channel_d_profiles.py
python3 modules/traffic-observatory/tests/test_isolated_channel_collector.py
python3 modules/traffic-observatory/tests/test_isolated_channel_snapshot.py
python3 modules/traffic-observatory/tests/test_isolated_channel_store.py
```

### Fixture tests

```bash
./modules/recovery-verification/tests/test-router-health.sh
./modules/dns-catalog-intelligence/tests/test-catalog-review.sh
./modules/dns-catalog-intelligence/tests/test-dns-forensics.sh
./modules/ghostroute-health-monitor/tests/test-health-monitor.sh
./modules/ghostroute-health-monitor/tests/test-vps-health-monitor.sh
./tests/test-module-entrypoints.sh
```

These tests validate:

- stable parsing of saved health/journal/report text
- stable Markdown rendering for humans and LLMs
- catalog review output shape
- DNS forensics snapshot/report formatting
- health monitor JSONL/status aggregation, local alert ledger, summary rendering
- VPS observer fixtures and merged GhostRoute health report rendering
- module-native entrypoints and reserved `scripts/` policy
- A/B/C managed-split parity: all home-first mobile channels must apply the
  same post-router `STEALTH_DOMAINS` / `VPN_STATIC_NETS` policy as Wi-Fi/LAN.
  `api.ipify.org` is only the pinned canary for that broader invariant.
- Managed domain policy sources: manual catalog, private/local catalog hook,
  auto-discovered domains, static CIDRs, Russian-TLD skip rules, and
  `domains-no-vpn.txt` exclusions.

They do not connect to the router.

### Syntax checks

```bash
bash -n verify.sh tests/check-shell-syntax.sh tests/run-console.sh tests/run-fast.sh tests/run-smoke.sh tests/run-performance.sh tests/run-all.sh tests/test-module-entrypoints.sh
bash -n modules/recovery-verification/bin/verify.sh modules/ghostroute-health-monitor/bin/router-health-report modules/traffic-observatory/bin/traffic-report modules/traffic-observatory/bin/traffic-daily-report modules/traffic-observatory/bin/traffic-summary modules/shared/lib/router-health-common.sh modules/recovery-verification/tests/test-router-health.sh
bash -n modules/dns-catalog-intelligence/bin/catalog-review-report modules/dns-catalog-intelligence/bin/dns-forensics-report modules/dns-catalog-intelligence/tests/test-catalog-review.sh modules/dns-catalog-intelligence/tests/test-dns-forensics.sh modules/secrets-management/bin/cleanup-vault-backups
sh -n modules/routing-core/router/firewall-start modules/routing-core/router/nat-start modules/dns-catalog-intelligence/router/domain-auto-add.sh modules/ghostroute-health-monitor/router/lib.sh modules/ghostroute-health-monitor/router/run-probes modules/ghostroute-health-monitor/router/aggregate modules/ghostroute-health-monitor/router/daily-digest modules/ghostroute-health-monitor/router/run-once modules/ghostroute-health-monitor/vps/lib.sh modules/ghostroute-health-monitor/vps/run-probes modules/ghostroute-health-monitor/tests/test-health-monitor.sh
bash -n modules/ghostroute-health-monitor/bin/ghostroute-health-report modules/ghostroute-health-monitor/tests/test-vps-health-monitor.sh
```

### Ansible syntax

```bash
cd ansible
ansible-playbook --syntax-check playbooks/20-stealth-router.yml
ansible-playbook --syntax-check playbooks/21-channel-b-router.yml
ansible-playbook --syntax-check playbooks/22-channel-c-router.yml
ansible-playbook --syntax-check playbooks/10-stealth-vps.yml
ansible-playbook --syntax-check playbooks/11-channel-b-vps.yml
ansible-playbook --syntax-check playbooks/30-generate-client-profiles.yml
ansible-playbook --syntax-check playbooks/99-verify.yml
```

### Live smoke

Live smoke reads the router/VPS and may require network access:

```bash
./verify.sh
./modules/ghostroute-health-monitor/bin/router-health-report
./modules/traffic-observatory/bin/traffic-report
cd ansible && ansible-playbook playbooks/99-verify.yml
```

The router play in `99-verify.yml` inspects existing state without applying
the routing hook or priming the managed set through DNS. A second verification
should see the same missing rule while the router remains unchanged. Preserve
failure evidence before separately authorized recovery, then verify again.

Expected health semantics:

- `STEALTH_DOMAINS` exists and has entries.
- sing-box REDIRECT listener on `:<lan-redirect-port>` exists.
- LAN TCP REDIRECT rules exist for `STEALTH_DOMAINS` and `VPN_STATIC_NETS`.
- LAN UDP/443 DROP rules exist for `STEALTH_DOMAINS` and `VPN_STATIC_NETS`.
- `api.ipify.org` is pinned through `ipify.org` and mirrored into the sing-box
  `stealth-domains` rule-set, so LAN/Wi-Fi and Channels A/B/C classify it the
  same way. This checker does not replace the general rule: all managed
  catalog domains/static CIDRs must follow the shared managed split after the
  traffic reaches the router.
- Manual `STEALTH_DOMAINS`, auto-discovered `STEALTH_DOMAINS`, live
  `STEALTH_DOMAINS` IP snapshots, and `VPN_STATIC_NETS` static CIDRs are all
  mirrored into the mobile sing-box source rule-sets.
- Russian TLDs and `domains-no-vpn.txt` entries are not auto-added to managed
  domains.
- legacy `fwmark 0x2000`, table `200`, and `singbox0` are absent.
- `br0 -> RC_VPN_ROUTE` is disabled.
- `OUTPUT -> RC_VPN_ROUTE` is disabled.
- Legacy WireGuard is disabled. The `wgs1` interface and its legacy routing
  jump are absent. The cold fallback configuration remains available.

## What Tests Do Not Cover

- Real packet forwarding correctness.
- Real Caddy/Xray handshakes.
- Actual client QR usability.
- Live secrets/vault values.
- Provider-side blocking behavior.

Use `ansible/playbooks/99-verify.yml` plus manual client checks for those.

## Documentation Consistency Check

After documentation updates:

```bash
rg '@wgc1|OUTPUT -j RC_VPN_ROUTE|PREROUTING -i br0 -j RC_VPN_ROUTE|server=/.*@wgc1' README*.md docs CLAUDE.md
```

Remaining matches must be explicitly marked as legacy, retired, rollback-only, or historical.
