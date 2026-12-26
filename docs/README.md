# GhostRoute Platform Docs

`docs/` contains repository-wide documentation: platform architecture,
operator onboarding, the module index, cross-module troubleshooting and future
planning.

Module-owned deep dives live next to their implementation under
`modules/<module>/docs/`. This keeps each module self-contained while leaving
`docs/` as the stable top-level navigation layer.

Public presentation docs are English-first: `README.md`, ADRs and security
docs should be readable without local context. Russian operator notes may stay
where they capture day-to-day maintenance details, especially when they are
local runbooks or historical planning notes.

## Start Here

[English README](../README.md) · [Русский README](../README-ru.md) · [Modules / Модули](../modules/README.md) · [Diagrams / Схемы](assets/diagrams/README.md#system-overview-and-traffic-diagrams)

| Question | English | Русский |
|---|---|---|
| Where do connections and reports go? | [System map](architecture.md#system-map) | [Карта системы](architecture.md#карта-системы) |
| What does Console measure? | [Measurement scope](traffic-types.md#dashboard-measurements) | [Смысл показателей](traffic-types.md#измерения-на-dashboard) |
| When do totals change? | [Publication](traffic-publication.md#two-clocks) | [Два цикла публикации](traffic-publication.md#ru) |
| Why do percentages differ? | [Worked example](traffic-publication.md#worked-example) | [Пример расчёта](traffic-publication.md#пример-расчёта) |
| Can a change ship? | [Release Quality](release-quality.md) | [Качество релиза](release-quality-ru.md) |
| How long do results last? | [Storage and maintenance](architecture.md#where-state-lives) | [Хранение и сверка](architecture.md#где-лежат-данные-о-трафике) |

### Platform and access

- [operational-modules.md](operational-modules.md) - canonical module map and ownership table.
- [architecture.md](architecture.md) - high-level GhostRoute architecture.
- [router-runtime-map.md](router-runtime-map.md) - sanitized map of what is installed on the ASUS Merlin router, with diagrams and runtime guardrails.
- [praefectus-ai/docs/vps-runtime-map.md](https://github.com/eiler2005/praefectus-ai/blob/main/docs/vps-runtime-map.md) - companion VPS-side runtime map for Channel M, Console and routing/app surfaces.
- [channels.md](channels.md) - channel handoff, Channel anyT and optional Amn lab status.
- [Channel anyT runbook and diagrams](../modules/routing-core/docs/channel-anytls-lab.md) - production AnyTLS, eight protected imports and automatic scoped recovery.
- Platform diagrams cover routing, lifecycle, recovery and administration. [English](assets/diagrams/ghostroute-platform-en.html) · [Русский](assets/diagrams/ghostroute-platform-ru.html)
- Router SSH, recovery paths and private syslog storage. [Operator guide](router-management-access.md) · [English diagram](assets/diagrams/ghostroute-management-en.png) · [Схема на русском](assets/diagrams/ghostroute-management-ru.png)
- [Channel Amn runbook](../modules/routing-core/docs/channel-amn-research.md) - isolated home-first AmneziaWG lab, eight client profiles and manual recovery.
- Channel Amn diagrams: [English](assets/diagrams/channel-amn-architecture-en.html) / [Русский](assets/diagrams/channel-amn-architecture.html).
- [dns-policy.md](dns-policy.md) - DNS leak and fingerprint policy for Channel A/B/C proofs.
- [privacy-assurance.md](privacy-assurance.md) - exit-identity acceptance, LAN guard limits and controlled recovery checks.
- [channel-c.md](channel-c.md) - detailed Channel C C1 native Naive and Shadowrocket compatibility status.
- [SECURITY.md](../SECURITY.md) - threat model, protected assets, non-goals and security workflow.
- [Post-quantum verification status](post-quantum-status.md) - checked deployment and remaining boundaries for REALITY, management access, and client TLS (Russian operator record).
- [console-router-ssh-access.md](console-router-ssh-access.md) - separate operator/service credentials, fixed router report permissions and staged retirement.
- [ansible/README.md](../ansible/README.md) - deployment, Vault, profile generation and verification control plane.
- [getting-started.md](getting-started.md) - first deploy and local setup workflow.
- [troubleshooting.md](troubleshooting.md) - cross-module incident diagnostics.
- [managed-egress-vps-boot-recovery.md](managed-egress-vps-boot-recovery.md) - managed-egress VPS boot-order diagnosis, safe recovery and post-upgrade gate.

## Module Docs

- [modules/routing-core/docs/](../modules/routing-core/docs/) - routing data plane, Channel A and Reality flow.
- [modules/ghostroute-health-monitor/docs/](../modules/ghostroute-health-monitor/docs/) - health monitor implementation and runbook.
- [Traffic Observatory](../modules/traffic-observatory/README.md) — router counters, RAM observations and the v3 fact contract.
- [Traffic Intelligence](../modules/traffic-intelligence/README.md) — VPS accounting, publication, attribution and release quality.
- [GhostRoute Console](../modules/ghostroute-console/README.md) — reports, SQLite, server queries and desktop/mobile views.
- [GhostRoute Guard for Mac](../modules/mac-privacy-guard/README.md) — optional browser policy and diagnostics.
- [Shared](../modules/shared/README.md) — internal module helpers.
- [modules/dns-catalog-intelligence/docs/](../modules/dns-catalog-intelligence/docs/) - domain discovery and catalog curation.
- [modules/performance-diagnostics/docs/](../modules/performance-diagnostics/docs/) - performance troubleshooting.
- [modules/reality-sni-rotation/docs/](../modules/reality-sni-rotation/docs/) - Reality SNI validation and rotation.
- [modules/client-profile-factory/docs/](../modules/client-profile-factory/docs/) - QR/VLESS profile workflow.
- [modules/secrets-management/docs/](../modules/secrets-management/docs/) - vault, local secrets and scans.
- [modules/secrets-management/docs/vault-offsite-backup.md](../modules/secrets-management/docs/vault-offsite-backup.md) - encrypted offsite Vault backup and restore drill.
- [modules/recovery-verification/docs/](../modules/recovery-verification/docs/) - failure modes and recovery procedures.

## Planning & Future Direction

These documents describe roadmap, draft, and not-yet-implemented work. They are
**not** a description of current runtime state — each carries a status note at the
top. Use them for direction and design intent, not for "what the system does
today."

- [routing-assurance-roadmap.md](routing-assurance-roadmap.md) - current routing/privacy/recovery priorities, evidence gates and explicit decisions to defer changes (`[RU primary]`, English summary).
- [future-improvements-backlog.md](future-improvements-backlog.md) - broader improvement ideas (`[RU primary]`); routing assurance items are owned by the register above.
- [managed-egress-failover-roadmap.md](managed-egress-failover-roadmap.md) - backend bank, implemented reserve modes and future failover scope.
- [Cold emergency egress](../modules/routing-core/docs/emergency-egress.md) - five-minute monitoring, thirty-minute outage window, serial qualification, state diagram and manual return.
- [ghostroute-console-post-mvp-roadmap.md](ghostroute-console-post-mvp-roadmap.md) - Console post-MVP priorities and broader backlog split.
- [traffic-facts-v3-and-pyramid-plan.md](traffic-facts-v3-and-pyramid-plan.md) - traffic-facts v3 machine-contract and Console pyramid refactor plan.
- [traffic-intelligence-layer-plan.md](traffic-intelligence-layer-plan.md) - traffic intelligence layer design on top of the v3 pipeline.
- [managed-domain-app-family-draft.md](managed-domain-app-family-draft.md) - draft app-family catalog over the active managed domains.
- [whitelist-mode.md](whitelist-mode.md) - how RU mobile whitelist mode affects every channel, and the design for a future Channel W survival lane.
