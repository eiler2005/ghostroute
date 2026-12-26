# GhostRoute Operational Modules

This document is the canonical module map for the repository. The physical
implementations and module-owned public commands live under `modules/`.
Repository-wide platform entrypoints remain visible at the root (`deploy.sh`,
`verify.sh`). The top-level `scripts/` directory is reserved for future
cross-repo utilities that do not have a clear module owner. Generated reports
remain local or on router/VPS runtime storage.

For the Ansible-specific deployment map of what is installed on the router,
what is installed on the VPS, and what remains local control-machine output,
see [ansible/README.md](../ansible/README.md).

For the sanitized runtime component, version and port/listener registry, see
[runtime-inventory.md](runtime-inventory.md). Its machine-readable source
is [configs/runtime-inventory.yml](../configs/runtime-inventory.yml).

## Module Map

[System map](architecture.md#system-map) · [Карта системы](architecture.md#карта-системы) · [Bilingual module directory](../modules/README.md) · [Find a command by task](#quick-navigation)

Open an implementation link for its module guide. The same VPS can host
several roles. For the actual release unit see [deployment boundaries](architecture.md#ansible-deployment-boundaries).

| Module | Purpose | Implementation | Public commands | Runtime / deploy target | Main docs | Tests | Mode |
|---|---|---|---|---|---|---|---|
| Routing Core | Production split-routing data plane: DNS classification, ipsets, sing-box REDIRECT, home Reality ingress, Reality egress, direct fallback, experimental Channel D NaiveProxy lab, Channel M regional service policy and the sing-box listener/watchdog scripts. | [`modules/routing-core`](../modules/routing-core/README.md) | `./deploy.sh`, `./modules/routing-core/router/update-singbox-rule-sets.sh`, `./modules/routing-core/bin/managed-egress-mode`, `./modules/routing-core/bin/build-channel-d-caddy`, `ansible-playbook playbooks/23-channel-m-reverse.yml`, `ansible-playbook playbooks/24-channel-d-router.yml` | router `/jffs/scripts/*`, `/opt/etc/sing-box/rule-sets`, `/jffs/scripts/singbox-watchdog.sh`, Channel D local Caddy binary/config, VPS docker bridge firewall persistence | `architecture.md`, `docs/channel-d.md`, `modules/routing-core/docs/network-flow-and-observer-model.md`, `modules/routing-core/docs/stealth-channel-implementation-guide.md`, `modules/routing-core/docs/channel-routing-operations.md` | `./verify.sh`, router health fixtures, `tests/test-channel-d-static.sh`, `tests/test-channel-m-static.sh` | Mutating only during explicit deploy, explicit rule-set refresh, or approved recovery |
| GhostRoute Health Monitor | Read-only health checks for router + VPS with local status, live A/B/C chain checks, managed egress backend-bank checks, summaries, digests and alert ledgers. | [`modules/ghostroute-health-monitor`](../modules/ghostroute-health-monitor/README.md) | `./modules/ghostroute-health-monitor/bin/live-check`, `./modules/ghostroute-health-monitor/bin/router-health-report`, `./modules/ghostroute-health-monitor/bin/ghostroute-health-report`, `./modules/ghostroute-health-monitor/bin/managed-egress-check`, `./modules/ghostroute-health-monitor/bin/egress-backend-health`, `/jffs/scripts/health-monitor/run-once` | router `health-monitor/`, VPS `/var/log/ghostroute/health-monitor`, local `reports/` | `modules/ghostroute-health-monitor/docs/stealth-monitoring-implementation-guide.md`, `modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md`, `troubleshooting.md` | `./modules/ghostroute-health-monitor/tests/test-health-monitor.sh`, `./modules/ghostroute-health-monitor/tests/test-egress-backend-health.sh`, `./modules/ghostroute-health-monitor/tests/test-vps-health-monitor.sh` | Read-only diagnostics |
| Traffic Observatory | WAN/LAN/Wi-Fi/Home Reality usage, traffic-evidence collection, traffic-facts v3 machine accounting, lightweight Dashboard counter summaries, QR-client activity, destination popularity, route evidence and log-tail live events. | [`modules/traffic-observatory`](../modules/traffic-observatory/README.md) | `./modules/traffic-observatory/bin/traffic-evidence`, `./modules/traffic-observatory/bin/traffic-facts`, `./modules/traffic-observatory/bin/traffic-summary`, `./modules/traffic-observatory/bin/traffic-report`, `./modules/traffic-observatory/bin/traffic-daily-report`, `./modules/traffic-observatory/bin/live-events-report` | router traffic counters, read-only DNS/flow evidence, read-only router log tails, local report output | `modules/traffic-observatory/docs/traffic-observability.md`, `modules/traffic-observatory/docs/llm-traffic-runbook.md`, `docs/ghostroute-console-architecture.md` | traffic/console JSON contract fixtures via `tests/run-all.sh` | Read-only diagnostics |
| Traffic Intelligence | VPS accounting, domain and application attribution, recent evidence and release quality. | [`modules/traffic-intelligence`](../modules/traffic-intelligence/README.md) | [Five-minute reader](../modules/traffic-intelligence/vps/fresh-pair.py), [accounting](../modules/traffic-intelligence/lib/accounting/), [watcher](../modules/traffic-intelligence/bin/traffic-watch.mjs), [quality CLI](../modules/traffic-intelligence/bin/release-quality.mjs) | Separate reader, network-isolated worker and library in the Console collector. | [Publication](traffic-publication.md), [release criteria](release-quality.md) | `./tests/run-traffic.sh --intelligence`, `--coverage` and `--release-quality` | One SQLite writer in the collector. Catalog updates require separate approval. |
| DNS & Catalog Intelligence | DNS lookup observation, domain discovery, managed catalog review and local domain journal. | [`modules/dns-catalog-intelligence`](../modules/dns-catalog-intelligence/README.md) | `./modules/dns-catalog-intelligence/bin/domain-report`, `./modules/dns-catalog-intelligence/bin/catalog-review-report`, `./modules/dns-catalog-intelligence/bin/dns-forensics-report` | router auto catalog, local `docs/vpn-domain-journal.md`, local `reports/` | `modules/dns-catalog-intelligence/docs/domain-management.md`, `modules/dns-catalog-intelligence/docs/x3mrouting-roadmap.md`, `modules/dns-catalog-intelligence/docs/stealth-domains-curation-audit.md`, `modules/dns-catalog-intelligence/docs/ai-tooling-domains.md` | `./modules/dns-catalog-intelligence/tests/test-catalog-review.sh`, `./modules/dns-catalog-intelligence/tests/test-dns-forensics.sh` | Discovery can update router auto catalog; repo changes are manual |
| GhostRoute Console | Serialized collection, SQLite storage, desktop and mobile views of prepared measurements, settings and audited actions. | [`modules/ghostroute-console`](../modules/ghostroute-console/README.md) | `./modules/ghostroute-console/bin/ghostroute-console` | VPS app and persistent data, public delivery through the buffer proxy. | [Architecture](ghostroute-console-architecture.md), [runbook](../modules/ghostroute-console/docs/operator-runbook.md) | [Data and browser suites](../modules/ghostroute-console/docs/testing.md) | Runtime-safe by default; live tail is read-only; catalog apply prepares audited local patches, no hidden router deploy |
| Performance Diagnostics Toolkit | Latency, retransmits, TCP tuning, MSS clamp, keepalive and LTE/Home Reality troubleshooting. | [`modules/performance-diagnostics`](../modules/performance-diagnostics/README.md) | `./verify.sh`, `./modules/ghostroute-health-monitor/bin/router-health-report`, documented diagnostics | health reports, router counters, local notes | `modules/performance-diagnostics/docs/routing-performance-troubleshooting.md`, `modules/traffic-observatory/docs/traffic-observability.md`, `modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md` | health baseline fixtures, live verify | Read-only diagnostics unless operator applies a fix |
| Reality SNI Rotation Guide | Validate, rotate, document and roll back Reality cover SNI choices. | [`modules/reality-sni-rotation`](../modules/reality-sni-rotation/README.md) | documented Ansible/Vault workflow | Ansible Vault, generated client artifacts | `modules/reality-sni-rotation/docs/sni-rotation-candidates.md`, `modules/secrets-management/docs/secrets-management.md`, `modules/routing-core/docs/stealth-channel-implementation-guide.md` | Ansible syntax + post-rotation verify | Mutating only with explicit operator approval |
| Client Profile Factory | Generate, view and clean QR/VLESS profiles for router identity, home-mobile clients, emergency profiles, selected-client Channel B/C/D artifacts, and the Channel M private service artifact. | [`modules/client-profile-factory`](../modules/client-profile-factory/README.md) | `./modules/client-profile-factory/bin/client-profiles`, `ansible-playbook playbooks/30-generate-client-profiles.yml` | `ansible/out/clients*`, `ansible/out/<service-egress>` gitignored artifacts | `modules/client-profile-factory/docs/client-profiles.md`, `getting-started.md`, `modules/secrets-management/docs/secrets-management.md` | syntax + secret hygiene checks | Local artifact generation; B/C/D artifacts are not automatic failover; Channel M env fragments and credentials stay outside git |
| Secrets Management | Vault templates, local secret storage, generated artifact isolation, offsite backup runbook and pre-push hygiene. | [`modules/secrets-management`](../modules/secrets-management/README.md) | `./modules/secrets-management/bin/init-stealth-vault.sh`, `./modules/secrets-management/bin/secret-scan`, `./modules/secrets-management/bin/cleanup-vault-backups --dry-run`, `ansible-vault edit` | `secrets/`, `ansible/secrets/`, `configs/private/`, `docs/private/`, `reports/` | `modules/secrets-management/docs/secrets-management.md` | `./modules/secrets-management/bin/secret-scan` | Local/private; never public tracked output |
| Mac Privacy Guard | Native SwiftUI/popup Auto GhostRoute with qualified mandatory proxy for Chrome's sensitive catalog, per-agent gates, optional browser and scoped HTTP diagnostics. | [`modules/mac-privacy-guard`](../modules/mac-privacy-guard/README.md) | `./modules/mac-privacy-guard/bin/guard`, `./modules/mac-privacy-guard/bin/install-mac` | User-owned app bundle and private Application Support; no router/VPS runtime | `modules/mac-privacy-guard/README.md`, `modules/mac-privacy-guard/docs/native-architecture.md`, `modules/mac-privacy-guard/docs/chrome-agent.md`, `modules/mac-privacy-guard/docs/strict-mode.md`, `modules/mac-privacy-guard/docs/operations.md`, `modules/mac-privacy-guard/docs/user-guide.md` | `./modules/mac-privacy-guard/tests/run.sh`, `swift run --package-path modules/mac-privacy-guard/native GuardNativeChecks`, `node modules/mac-privacy-guard/tests/diagnostics.mjs`, `node modules/mac-privacy-guard/tests/browser.mjs`, `node modules/mac-privacy-guard/tests/strict-browser.mjs`, `node modules/mac-privacy-guard/tests/pac.mjs`; [test guide](../modules/mac-privacy-guard/tests/README.md) | Explicit proxy/privacy ownership and per-profile acceptance; outside-catalog destinations remain ordinary; preserves router channel ownership |
| Recovery & Verification Toolkit | Live verification, invariant checks, repo/static architecture audits, incident recovery and cold fallback procedures. | [`modules/recovery-verification`](../modules/recovery-verification/README.md) | `./verify.sh`, `./modules/recovery-verification/bin/verify.sh`, `./modules/recovery-verification/bin/audit-fixes`, `ansible-playbook playbooks/99-verify.yml` | verification output, router runtime state, `/jffs/scripts/emergency-enable-wgc1.sh` | `modules/recovery-verification/docs/failure-modes.md`, `docs/archive/roadmaps/architecture-improvement-roadmap-2026-04-26.md`, `docs/adr/`, `troubleshooting.md`, `modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md`, `modules/routing-core/docs/channel-routing-operations.md` | `./modules/recovery-verification/tests/test-router-health.sh`, `./modules/recovery-verification/tests/test-audit-fixes.sh` | Read-only by default; fallback scripts mutate only with explicit operator action |

[Shared libraries](../modules/shared/README.md) ship with their callers. Test the affected callers when changing a helper.

## Operating Rules

Traffic Intelligence owns [release quality](release-quality.md) in the existing
VPS worker. Its [CLI](../modules/traffic-intelligence/bin/release-quality.mjs)
and both traffic pages read the same results. [Инструкция оператора](release-quality-ru.md).

Routing Core owns the opt-in [cold emergency egress](../modules/routing-core/docs/emergency-egress.md)
and `./modules/routing-core/bin/emergency-egress`. It changes only a reviewed
single-active-profile pair after thirty continuously failed minutes; qualifying
and switching stop the former profile before starting the reserve. Return is
manual and a successful serial live drill is required before enabling the cron.

Routing Core also owns [Channel anyT](../modules/routing-core/docs/channel-anytls-lab.md):
`bin/channel-anytls-profile`, its isolated controller/policy projection and
`31-channel-anytls-lab.yml`. It has separate process/INPUT ownership, eight private
client imports and scoped boot, firewall and process recovery. Existing channels
are preserved; retained WireGuard/Amn configuration is disabled in steady state.
The eight issued anyT imports are production credentials governed by the
[protected contract](../AGENTS.md#channel-anyt-protected-production-contract).
Use `status` for inspection; `enable` reinstalls/restarts the service. Shared
platform health does not replace its own authenticated application check.
`bash modules/ghostroute-health-monitor/bin/channel-anyt-check` supplies that
read-only gate, including approval/settings verification. The shared shell and
Ansible deploy gates and the anyT playbook invoke it automatically.

Routing Core also owns the opt-in [Channel Amn lab](../modules/routing-core/docs/channel-amn-research.md):
`bin/build-channel-amn`, `bin/channel-amn-profile`, the isolated router controller
and `28-channel-amn-lab.yml`. It shares policy inputs with production but has
separate processes and no boot/watchdog ownership. Client Profile Factory
documents its eight named private imports; `tests/test-channel-amn.sh` covers
the lab contract.

- Module-owned commands live in `modules/<module>/bin`, router runtime scripts
  in `modules/<module>/router`, VPS runtime scripts in `modules/<module>/vps`,
  shared helpers in `modules/shared/lib`, and module-owned deep dives in
  `modules/<module>/docs`.
- Root `deploy.sh` and `verify.sh` are platform entrypoints, not module-owned
  commands. Keep them at the repository root for operator visibility.
- `scripts/` is reserved for common repo utilities without a clear module
  owner. It is not a place for module shortcuts.
- Install router/VPS runtime implementations from `modules/`; remote runtime
  paths such as `/jffs/scripts/*` remain stable.
- Generated latest reports belong in local `reports/` or router/VPS runtime
  storage, not in tracked public docs.
- `docs/vpn-domain-journal.md` is a local gitignored STEALTH/Reality catalog
  journal. It may be updated by local reports, but raw journal entries should
  not be committed.
- Global `README.md` and `README-ru.md` are protected surfaces: update them
  only with small additive notes, not structural rewrites.
- Public docs should describe stable behavior, interfaces and recovery paths;
  incident snapshots and one-off execution plans should stay local or be
  summarized into stable docs.

Current routing security, recovery evidence and conditional improvements are
tracked in [Routing Assurance Roadmap](routing-assurance-roadmap.md). Keep public
capability descriptions here and deployment-specific acceptance in private reports.

## Quick Navigation

| Need | Start here |
|---|---|
| Hand off a change, its acceptance and private recovery copies | [Verification and recovery handoff](verification-and-recovery-handoff.md) |
| Use GhostRoute Guard on Mac | [User guide](../modules/mac-privacy-guard/docs/user-guide.md) · [tests and acceptance](../modules/mac-privacy-guard/tests/README.md) |
| Understand current traffic flow | [Packet path and observer positions](../modules/routing-core/docs/network-flow-and-observer-model.md) |
| Check whether the setup is healthy | [Health monitor runbook](../modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md) |
| Qualify an application egress before switching | [Egress qualification](../modules/ghostroute-health-monitor/docs/egress-qualification.md) |
| Read traffic usage and QR-client activity | [Traffic counters and their limits](../modules/traffic-observatory/docs/traffic-observability.md) |
| Review traffic labels and advisory actions | [Traffic Intelligence](../modules/traffic-intelligence/README.md) and Console `/intelligence` |
| Check traffic publication, freshness and coverage over time | [Traffic Intelligence stability checks](traffic-types.md#stability-checks) · [Проверка стабильности](traffic-types.md#проверка-стабильности) |
| Add or review managed domains | [Domain management](../modules/dns-catalog-intelligence/docs/domain-management.md) |
| Investigate slow clients | [Performance diagnostics](../modules/performance-diagnostics/docs/routing-performance-troubleshooting.md) |
| Rotate Reality SNI | [Rotation candidates](../modules/reality-sni-rotation/docs/sni-rotation-candidates.md) |
| Generate QR profiles | [Profile guide](../modules/client-profile-factory/docs/client-profiles.md) |
| Operate Channel Amn or export its eight profiles | [Channel Amn guide](../modules/routing-core/docs/channel-amn-research.md) · [diagrams](assets/diagrams/README.md#channel-amn-diagrams) in RU and EN |
| Prepare or audit secrets | [Secrets and local storage](../modules/secrets-management/docs/secrets-management.md) |
| Recover from incidents | [Failure modes](../modules/recovery-verification/docs/failure-modes.md), [troubleshooting](troubleshooting.md) and [VPS recovery](managed-egress-vps-boot-recovery.md) |
| Use private operator SSH, test LAN/bastion recovery or review router logins | [Router access and log archive](router-management-access.md) · [Access diagram](assets/diagrams/ghostroute-management-en.png) · Ansible playbooks `26-router-management-access.yml` and `27-router-management-backup.yml` |
| Separate Console and operator router credentials | `docs/console-router-ssh-access.md`; staged playbook `29-console-router-access.yml` |
| Replace Entware USB and retire temporary RAM recovery | `modules/recovery-verification/docs/usb-replacement.md` |
| Check component versions and port ownership | `docs/runtime-inventory.md` |
| Review archived architecture improvement priorities | `docs/archive/roadmaps/architecture-improvement-roadmap-2026-04-26.md` and `docs/adr/` |
