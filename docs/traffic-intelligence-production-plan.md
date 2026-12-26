# Traffic Intelligence 2.1 release plan

[Русский](traffic-intelligence-production-plan-ru.md) · [Release Quality](release-quality.md) · [Architecture and operations](traffic-publication.md) · [ADR](adr/0013-release-quality.md)

Revision 2.2 with the five-minute publication amendment. These are acceptance criteria. Record measured baselines, catalog decisions and rollout results separately in the private release record. Use stage numbers as review references and fill in a fresh copy of the checklist for each release.

## 1. Development Strategy

### 1.1 Baseline Metrics

Control metrics for the baseline and test catalogs are stored in a closed report. Compare the reference and the candidate repeatedly on the same facts with a per-transport breakdown.

### 1.2 Adopted Decisions

| Component | Decision |
| --- | --- |
| Domain Intelligence | Freeze the current algorithm |
| Additional DNS | Keep enabled |
| TCP Shadow | Conclude the experiment |
| QUIC Observer | Keep disabled |
| USB | Preserve the current mode |
| Traffic Intelligence | Primary development direction |
| Release Quality | Introduce continuous monitoring |
| Console | Display prepared data |
| Application catalog | Approve every update manually |
| Router | Apply only important and proven fixes |
| Mac | Exclude from the mandatory operational chain |

## 2. Mandatory Development Standard

Priority P0. Applies to all subsequent stages and all future project changes.

Codify the rules in AGENTS.md, CONTRIBUTING.md, and the testing documentation.

Every functional change must pass the full cycle.

```
Task description and expected result
                  ↓
Analysis of the current architecture
                  ↓
Preparation of test scenarios
                  ↓
Implementation
                  ↓
Automated and regression tests
                  ↓
Independent review
                  ↓
Documentation and architecture updates
                  ↓
Release quality verification
                  ↓
Commit / Push / Deploy
                  ↓
Production verification
                  ↓
Monitoring and confirmation of the result
```

### 2.1 Required Deliverables of Every Change

| Artifact | Requirement |
| --- | --- |
| Source code | Verified implementation |
| Tests | Positive and negative scenarios |
| Regression tests | Coverage of previously discovered defects |
| Technical description | What changed, why, and how it works |
| User-facing text | Behavior and interface changes |
| Architecture | Update of affected components and connections |
| Diagrams | Consistency with the actual implementation |
| RU/EN documentation | Synchronized updates |
| Changelog | Description of the significant change |
| Release Quality | Results before and after |
| Operations runbook | Diagnostics, limitations, and recovery |
| Rollback | Verified rollback procedure |

If a change does not affect a specific document or architecture diagram, record this in the review result. Artificial file edits are not required.

### 2.2 Readiness Rule

A functional change is considered complete only after all applicable requirements are fulfilled.

Deferring mandatory tests and documentation updates to an undefined later stage is prohibited.

## 3. Target Architecture

```mermaid
flowchart LR
    R[Router RAM] --> F[Short VPS cycle]
    R --> S[Full VPS cycle]
    F --> V[Validate pair]
    V --> T[Traffic Intelligence]
    T --> Q[History and quality]
    S --> D[(SQLite)]
    D --> C[TI client aggregates]
    C --> U[Console]
    Q --> U
    Q --> L[CLI]
```

Architectural constraints

- Keep the existing Traffic Intelligence container on the VPS.
- Implement Release Quality as an internal module of Traffic Intelligence.
- Preserve a single serialized owner of SQLite writes.
- Reuse the existing isolated traffic-watch for the Release Quality publication cycle.
- Do not create additional persistent containers.
- Do not add new cron jobs on the router.
- Do not add persistent packet observers.
- Eliminate any monitoring dependency on a laptop.
- Preserve the memory and disk load limits.

## 4. New Release Quality Module

Priority P0.

Create a permanent subsystem for assessing release stability and quality.

### 4.1 Repository Layout

```
docs/
├── traffic-intelligence-production-plan.md
├── traffic-intelligence-production-plan-ru.md
├── traffic-quality.md
├── release-quality.md
├── release-quality-ru.md
└── adr/
    └── 0013-release-quality.md

modules/traffic-intelligence/
├── lib/
│   └── release-quality/
│       ├── criteria.mjs
│       ├── history.mjs
│       ├── regression.mjs
│       ├── comparison.mjs
│       └── versions.mjs
├── bin/
│   └── release-quality.mjs
└── tests/
    └── release-quality*.test.mjs
```

Reuse the existing metric calculation functions. Place all Release Quality tests under `modules/traffic-intelligence/tests/release-quality*.test.mjs`. Record the design rationale in `docs/adr/0013-release-quality.md`.

### 4.2 Independent Metrics

Minimum values are the acceptance defaults. Goals are development targets and are shown separately from the defaults.

| Metric | Minimum (default) | Goal |
| --- | --- | --- |
| Data Integrity | 100% | 100% |
| Domain Coverage | 45% | 60% |
| Application Coverage | 80% | 90% |
| Confirmed Apps / Total | 36% | 54% |
| Traffic Type Coverage | Observation | Growth |
| Freshness | Up to 10 minutes for acceptance | Up to 10 minutes |
| Processing Time | Up to 45 seconds | No regression |
| Router Stability | No new failures | 100% |
| USB Health | No new errors | 100% |

The 90% and 54% goals are targets for further development, not acceptance gates.

### 4.3 Mathematical Invariants

```
F = measured client bytes
H = bytes with a confirmed name
A = named bytes with a confirmed application

Domain Coverage      = H / F
Application Coverage = A / H
Confirmed Apps Total = A / F

0 ≤ A ≤ H ≤ F
```

Additional checks

```
download + upload = measured bytes

applications + shared infrastructure
+ background + catalog gaps = H

typed + tentative + unknown = F
```

Compute period percentages from byte sums. A zero denominator returns null.

### 4.4 Quality Statuses

| Status | Meaning |
| --- | --- |
| 🟢 pass | Requirements met |
| 🟡 below_minimum | Coverage below the threshold |
| 🟡 insufficient | Not enough observations |
| 🔴 invalid | Integrity violated |
| ⚪ unavailable | Metric unavailable |

Additionally compute a trend — improving, stable, declining, regression, unknown.

Preserve compatibility with the existing overall quality status.

### 4.5 Versioning

Every new summary records the actual versions of

- the release
- the collector
- the domain determination mechanism
- the application catalog
- the classifier
- the quality policy

Mark older data without a confirmed version as unknown.

## 5. Continuous Quality Monitoring

### 5.1 Cadence

Use the existing traffic-watch.

After each new data generation is published

1. Verify integrity.
2. Compute the metrics.
3. Record component versions.
4. Update the history.
5. Compute trends.
6. Detect regressions.
7. Prepare data for the Console.

Check for a new generation once per minute. Never re-analyze unchanged data.

### 5.2 History and Rotation

| Period | Granularity |
| --- | --- |
| 24 hours | Five-minute intervals |
| 7 days | Detailed observations and reports |
| 14 days | Daily summaries |
| 30 days | Daily summaries |
| 90 days | Daily metrics and release history |

Preserve the existing limit of 672 detailed reports over seven days.

Build the 14, 30, and 90-day windows from a single compact set of daily aggregates.

For each day store

- measured bytes
- recognition metrics
- CDN and background traffic distribution
- TCP and UDP
- observation completeness
- error counts
- processing time
- component versions
- detected regressions

Never store real domains, IP addresses, or client identifiers in the shared quality history.

Protection against double counting

- Deduplication of five-minute intervals.
- No repeated accrual after a restart.
- Correction of an existing interval when a confirmed fix arrives.
- Recomputation of the affected daily summary.
- Separation of results from different versions.
- Explicit display of history incompleteness.

### 5.3 Sharp-Drop Detection

| Event | Warning | Critical |
| --- | --- | --- |
| Domain Coverage | −10 percentage points | −20 percentage points |
| Application Coverage | −10 percentage points | −20 percentage points |
| Integrity | Missed interval | Broken arithmetic or detected duplicates |
| Freshness | More than 10 minutes | More than 45 minutes |
| Snapshot processing | Regular slowdown | Exceeding 45 seconds |
| USB | Load growth | New I/O error |
| Collector | Skip due to protection | Repeated stops |

Compare current metrics against the median of comparable time windows over the previous seven days.

Confirming a regression requires

- at least three historical observations
- sufficient traffic volume
- a comparable measurement scope
- confirmation in two non-overlapping windows

Show a drop of 20 percentage points or more immediately as a preliminary signal.

Show integrity and USB errors immediately when a confirmed source exists.

Account separately for night activity, large downloads, video calls, tunnels, and changes in the client mix.

### 5.4 Approved Extension

The following extension is approved and forms part of this plan.

- Release Quality publishes its summary independently every five minutes. Publication does not wait for a new main data generation and never reprocesses unchanged data.
- The publication cycle reuses the existing isolated traffic-watch. No additional persistent containers and no new router cron jobs are introduced.
- The full collector owns serialized ledger writes. The isolated watcher publishes quality history in atomic JSON files.
- A daily off-peak maintenance window runs from 04:15 to 05:30 MSK. The scheduled WAL checkpoint and incremental vacuum attempt run in this window.
- Rolling expiry of bulky copies continues uninterrupted and is never blocked or paused by the maintenance window.
- All extension changes are verified before integration into master.

## 6. Release Quality in the Console

Add a dedicated section on desktop and in the mobile version.

### 6.1 Main Card

```
[ Today ] [ 7D ] [ 14D ] [ 30D ] [ 90D ]
```

### 6.2 Charts

- Domain recognition.
- Application recognition.
- Application share of total traffic.
- Unknown traffic.
- Shared infrastructure and CDN.
- Interval completeness.
- Processing time.
- Collector state.

Annotate charts with releases, catalog changes, data gaps, regressions, and metric recovery.

### 6.3 Release History

Display for each version

- activation time
- changed components
- metrics before and after
- sample size
- comparison confidence
- verification status
- rollback version

Label recomputed results and real operational results separately.

### 6.4 Alerts

Use the existing Console alert mechanism.

Add deduplication, first and last detection timestamps, and automatic closure after recovery.

Do not connect external notifications yet.

### 6.5 CLI

Provide operator commands.

```
# Set OUT to the published aggregate directory and BEFORE and AFTER to exact release identifiers in history. CLI output supports JSON and both ru and en.
node modules/traffic-intelligence/bin/release-quality.mjs --dir "$OUT" --lang en status
node modules/traffic-intelligence/bin/release-quality.mjs --dir "$OUT" --lang en history --days 14
node modules/traffic-intelligence/bin/release-quality.mjs --dir "$OUT" --lang en history --days 30
node modules/traffic-intelligence/bin/release-quality.mjs --dir "$OUT" --lang en history --days 90
node modules/traffic-intelligence/bin/release-quality.mjs --dir "$OUT" --lang en compare --before "$BEFORE" --after "$AFTER"
node modules/traffic-intelligence/bin/release-quality.mjs --dir "$OUT" --lang en regressions
```

Support JSON and text reports in Russian and English.

## 7. Data Integrity Fixes

Priority P0.

Preserve the prepared interval-acknowledgment fix.

### 7.1 Midnight Rollover

Close the confirmed defect that loses the final intervals of the previous day.

- Confirm completeness of the last eight polls.
- Transfer the verified tail of the previous day.
- Accept only missing complete intervals.
- Protect against repeated accrual.
- Recompute daily, weekly, and monthly aggregates.
- Persist a marker for an unfinished recomputation.

Installation order

1. Compatible Traffic Intelligence handler on the VPS.
2. Server-side traffic-evidence and traffic-facts handlers.
3. Minimal change to the existing router collector.
4. One hour of controlled observation.
5. Verification of a real midnight rollover.

On rollback, restore the router collector first.

### 7.2 Partial DNS Data

Ship the prepared fix as a separate change only upon confirmed need.

Preserve memory limits, TTL control, client ownership, and handling of ambiguous answers.

### 7.3 Acceptance Criteria

- 12 of 12 primary intervals.
- Matching record counts.
- Matching inbound and outbound bytes.
- Verified day rollover.
- No repeated accrual.
- No new USB errors.
- No channel or DNS regressions.
- Updated technical documents and tests.

## 8. Application Recognition Development

Priority P1. VPS only.

### 8.1 Independent Application Catalog

Keep the domain confirmation mechanism separate from application classification.

A catalog change must never affect measured bytes, domain determination, or routing.

### 8.2 Gap Analysis

Extend the existing catalog-gaps.mjs.

Analyze the last 72 hours for

- named bytes without an application
- the largest gaps
- assignment recurrence
- TCP and UDP
- shared infrastructure
- background services
- potential recognition gain

### 8.3 First Improvement Queue

- Verify mail service rules.
- Fix misclassification of individual video destinations.
- Investigate large UDP destinations.
- Expand the catalog based on confirmed specialized destinations.

Every catalog update ships with a technical description, rule rationale, tests, and a metric comparison.

Always show the effect both with and without the single largest transfer.

Activation of every catalog update requires manual operator approval.

## 9. UDP, Video Calls, and VPN

Priority P1. VPS only.

Develop server-side typing using existing data.

- Confirmed names.
- Public specialized service networks.
- Transfer duration and direction.
- Bidirectional exchange.
- Assignment stability.
- Number of concurrent connections.
- Volume distribution across intervals.

| Level | Interpretation |
| --- | --- |
| High | Verified specialized destination |
| Medium | Several consistent independent signals |
| Low | Behavioral hypothesis |
| Unknown | Insufficient evidence |

Use anonymized scenarios of video calls, streaming, background downloads, and VPN for regression testing.

Probabilistic estimates never increase confirmed domain or application coverage.

## 10. Completing the Console and Traffic Intelligence Split

Move the remaining business logic from Console server selectors into Traffic Intelligence.

- Application grouping.
- Source priorities.
- Calculation of confirmed and tentative volumes.
- Residual traffic.
- Per-client aggregation.
- Release quality calculation.

Verify the potential defect where the site list is limited before the overall application ranking is computed.

Correct sequence

```
All eligible facts of the period
        ↓
Evidence verification
        ↓
Classification
        ↓
Aggregation
        ↓
Totals calculation
        ↓
Sorting and pagination
        ↓
Console
```

The Console is responsible only for display, filters, navigation, and formatting.

Add version compatibility control for the classifier, client aggregates, and diagnostic summaries.

## 11. Testing

Mandatory for every stage.

### 11.1 Dedicated Release Quality Group

Add the command

```
./tests/run-traffic.sh --release-quality
```

Include it in the overall `--all` suite. Keep the test files under `modules/traffic-intelligence/tests/release-quality*.test.mjs`.

Mandatory scenarios

| Test | Expected result |
| --- | --- |
| Domains above threshold, applications below | Independent statuses |
| Zero denominator | null |
| Insufficient night traffic | insufficient |
| Repeated snapshot | No volume increase |
| Overlapping windows | No double counting |
| Late correction | Recomputation of the affected day |
| Seven-day expiry | Removal of details |
| Ninety-day expiry | Removal of stale summaries |
| Version change | New release marker |
| Different aggregate versions | Protection against incorrect comparison |
| Sharp drop | Warning |
| Large CDN transfer | Diagnosis of a composition change |
| Recovery | Alert closure |
| Publication failure | Previous result preserved |
| Container restart | History preserved |
| Release rollback | Reproducible result |
| Privacy | No identifiers in the shared history |
| Independent five-minute publication | A fresh LAN generation publishes during a full rebuild |
| Concurrent write attempts | Full SQLite writer remains serialized |
| Maintenance window boundaries | Heavy maintenance only within 04:15–05:30 MSK |
| Rolling expiry during maintenance | Bulky copy expiry continues uninterrupted |

### 11.2 Additional Groups

| Group | Checks |
| --- | --- |
| Accounting | Duplicates, intervals, directions |
| Midnight | Midnight, week and month boundaries |
| DNS | TTL, DHCP, conflicts, partial answers |
| Domains | Independence from the application catalog |
| Applications | Positive and negative matches |
| UDP | Ambiguous services, video calls, VPN |
| CDN | No false attribution |
| Client analytics | Complete grouping before pagination |
| Performance | Memory, time, reprocessing |
| Documentation | Links, commands, interfaces, currency |
| GUI | Desktop, mobile, Safari, filters and navigation |

### 11.3 Mandatory Pre-Release Checks

```
./tests/run-fast.sh
./tests/run-traffic.sh --accounting
./tests/run-traffic.sh --dns
./tests/run-traffic.sh --intelligence
./tests/run-traffic.sh --release-quality
./tests/run-traffic.sh --coverage
./tests/run-traffic.sh --code-coverage
./tests/run-traffic.sh --data
./tests/run-traffic.sh --gui
./tests/run-traffic.sh --all
```

Run the live check separately.

```
./tests/run-traffic.sh --quality --summary ru
```

Target coverage of the changed Traffic Intelligence layer

- line coverage ≥95%
- branch coverage ≥88%
- mandatory scenarios for previously discovered defects
- no untested critical paths

For the Console, local browser tests, the mobile version, WebKit/iPhone, and a check of the published interface are mandatory.

## 12. Documentation, Architecture, and Technical Writing

Priority P0. Mandatory for all changes.

### 12.1 Updating Existing Documents

| Document | What to update |
| --- | --- |
| README.md | Overall architecture and capabilities |
| README-ru.md | Russian version |
| AGENTS.md | Development and acceptance rules |
| CONTRIBUTING.md | Change contribution procedure |
| CHANGELOG.md | History of significant changes |
| docs/architecture.md | Platform architecture |
| docs/ghostroute-console-architecture.md | Console responsibility boundaries |
| docs/operational-modules.md | Module owners and commands |
| docs/operational-slos.md | Stability indicators |
| docs/testing.md | Testing strategy |
| docs/traffic-quality.md | Quality contract and criteria |
| docs/traffic-types.md | Traffic types and confidence |
| docs/deployment-and-rollback.md | Deployment and recovery |
| tests/README.md | Test groups and run order |

Also update the corresponding READMEs, operator instructions, and architecture documents inside the Traffic Intelligence, Traffic Observatory, and Console modules.

### 12.2 New Documents

Prepare in Russian and English

1. Traffic Intelligence Production Plan — the approved implementation plan.
2. Release Quality — metrics, formulas, acceptance criteria.
3. Traffic Intelligence Architecture — components and data flow.
4. Application Classification — application determination rules.
5. Traffic Quality Monitoring — history and regression detection.
6. Operator Runbook — diagnostics and recovery.
7. Architecture Decision Record — rationale for moving analytics to the VPS and separating the mechanisms, recorded in docs/adr/0013-release-quality.md.

If a corresponding document already exists, extend it instead of creating a duplicate.

### 12.3 Architecture Diagrams

Prepare and update the following diagrams.

| Diagram | Content |
| --- | --- |
| Overall architecture | Router → VPS → Console |
| Data lifecycle | Collection, verification, processing, publication |
| Domain Intelligence | Sources and name confirmation |
| Application Intelligence | Catalog and recognition rules |
| Release Quality | Metrics, history, alerts |
| Data storage | RAM, USB, VPS, SQLite, rotation |
| Deployment | Modular installation and rollback |
| Per-client flows | Formation of client statistics |

Use GPT Image for visual architecture diagrams per the previously selected preference.

For technical reproducibility, also keep an editable Mermaid representation of the key diagrams.

Verify diagrams against the actual code, data flow directions, and component boundaries.

### 12.4 User-Facing Texts

Prepare clear descriptions for the Console covering

- what each metric means
- how the percentage is calculated
- why traffic may remain unknown
- how domain, application, and traffic type differ
- why CDN is accounted separately
- what an insufficient data volume means
- why an alert appeared
- how to read a version comparison

Support Russian and English for the CLI and operator reports.

### 12.5 Documentation Verification

Before completing each stage, verify

- documentation matches the implemented behavior
- listed commands work
- links are correct
- parameter names are current
- architecture diagrams are consistent
- Russian and English versions carry identical content
- no secrets or identifying operational data are present
- no obsolete mechanisms are referenced as active

Store real home measurement results exclusively in closed operator reports.

## 13. Performance and Data Safety

### 13.1 Router

Preserve the current memory limits, collector protection mechanisms, staggering of heavy operations, and USB mode.

Do not introduce a large RAM buffer, additional persistent interceptors, or expanded packet logs.

### 13.2 VPS

| Resource | Limit |
| --- | --- |
| Analyzer CPU | 0.5 core |
| Analyzer RAM | 1,152 MiB |
| Container swap | 0 |
| Snapshot processing | Up to 45 seconds |
| Maximum snapshot pair size | 384 MiB |
| Detailed history | 7 days |
| Compact quality history | 90 days |

The allowed increase in median classification time on identical input data is up to one second relative to the reference.

Avoid repeated full SQLite reads and parallel heavy recomputations. Run heavy maintenance only inside the daily window defined in section 5.4.

Expire only the expired artifacts of the corresponding module and verified obsolete builds.

## 14. Implementation Order

| Stage | Work | Tests and documentation |
| --- | --- | --- |
| 0 | Save the plan in Markdown | Mandatory |
| 1 | Capture the production reference | Mandatory |
| 2 | Implement Release Quality | Mandatory |
| 3 | Implement the 7/14/30/90-day history | Mandatory |
| 4 | Implement regression detection | Mandatory |
| 5 | Add the CLI | Mandatory |
| 6 | Fix integrity and the day rollover | Mandatory |
| 7 | Run one hour of controlled observation | Verification protocol |
| 8 | Verify the day rollover | Verification protocol |
| 9 | Add Release Quality to the Console | GUI and documentation |
| 10 | Ship the approved changes | Production verification |
| 11 | Investigate catalog gaps | Analytical report |
| 12 | Approve catalog changes | Manual decision |
| 13 | Update the catalog | Mandatory |
| 14 | Develop UDP and typing | Mandatory |
| 15 | Complete the analytics and GUI split | Mandatory |
| 16 | Conduct the final architecture review | Mandatory |
| 17 | Integrate verified changes into master | Final verification |

Stages 2 through 5 include the approved extension from section 5.4. Stage 17 requires successful verification before integration into master.

Use separate, logically complete commits for each stage. Include code, tests, and the documentation related to the change in one reviewable set.

## 15. Work Organization for Implementation and Review

Architecture and acceptance remain independent of implementation. A separate model prepares code, tests, documentation, and diagram captions. The architecture owner verifies the calculations and manages releases. The owner approves the catalog manually. Never pass secrets or real data to an external model.

## 16. Definition of Done

The Traffic Intelligence stabilization project is considered complete after the following conditions are fulfilled.

Implementation

- [ ] Release Quality is extracted into a standalone module.
- [ ] Automatic history for 7, 14, 30, and 90 days works.
- [ ] Sharp-drop detection works.
- [ ] Alerts are available in the Console.
- [ ] The operator CLI works.
- [ ] Release versions are displayed and compared.
- [ ] The midnight rollover is fixed.
- [ ] Primary control intervals are reconciled at 100%.
- [ ] Domains and applications are calculated independently.
- [ ] No new USB or memory problems exist.
- [ ] The Console displays prepared data.
- [ ] Independent five-minute Release Quality publication operates inside the existing isolated traffic-watch.
- [ ] The full SQLite writer remains serialized.
- [ ] The daily 04:15–05:30 MSK maintenance window and uninterrupted rolling expiry of bulky copies are verified.

Testing

- [ ] All new mechanisms are covered by tests.
- [ ] Regression tests exist for the fixed defects.
- [ ] Code coverage is verified.
- [ ] Performance and resource consumption are verified.
- [ ] Desktop and Mobile are verified.
- [ ] The rollback scenario is verified.

Documentation

- [ ] The plan is saved in Markdown.
- [ ] Repository development rules are updated.
- [ ] Technical descriptions of all changes are written.
- [ ] User-facing texts are prepared.
- [ ] The overall architecture is updated.
- [ ] Individual module architectures are updated.
- [ ] Architecture diagrams are updated.
- [ ] Operations instructions are current.
- [ ] Testing instructions are current.
- [ ] Installation and rollback instructions are current.
- [ ] Russian and English versions are synchronized.
- [ ] The Changelog is updated.
- [ ] Links and the absence of secrets are verified.

Release

- [ ] Independent review is completed.
- [ ] Verification is completed before integration into master.
- [ ] Verified changes are integrated into master.
- [ ] Commit and push are completed.
- [ ] Production operability is confirmed.
- [ ] Continuous release quality monitoring is started.
- [ ] Obsolete branches and builds are removed after confirming that all changes are preserved.

Final project principle — every change ships together with tests, a technical description, current architecture, documentation, quality measurement results, and a recovery path. This becomes the permanent development standard of GhostRoute.
