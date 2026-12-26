# DNS & Catalog Intelligence Module Overview

[All modules / Все модули](../README.md) · [System map](../../docs/architecture.md#system-map) · [Карта системы](../../docs/architecture.md#карта-системы)

## Purpose

DNS & Catalog Intelligence observes DNS lookup evidence, discovers candidate
domains, reviews managed catalogs and keeps manual rules separate from
auto-discovered entries.

The routing catalog affects [destination policy](../routing-core/README.md).
The [application catalog](../traffic-intelligence/README.md#private-catalog-review)
labels verified names in reports. Each has a separate review process.

Чтобы изменить путь соединения, проверьте [правила доменов](docs/domain-management.md).
Если трафик идёт верно, но сервис не распознан, начните с
[проверки имени и приложения](../../docs/traffic-publication.md#пример-расчёта).
Изменять маршрут для исправления подписи в Console не требуется.

## Features

- Router-side DNS observation and optional auto-add workflow.
- Catalog review for domain suffixes and static network coverage.
- DNS forensics snapshots for "who looked up what" investigations.
- Local gitignored domain journal for operational notes and capacity snapshots.

## How It Works

Router-side discovery reads dnsmasq evidence, validates candidates against the
configured policy and writes auto-discovered catalog state on the router. Local
report commands review repo catalogs and DNS snapshots without changing runtime
state.

The discovery and forensics readers accept plain dnsmasq queries and
`log-queries=extra` in the same log. Both read the question and client from
the end of the line. Source-device lookup uses the complete queried name.
Install these readers before enabling tagged logging. Restore plain logging
before rolling back to positional readers.

## Architecture

- `router/` contains router-side discovery and blocklist refresh scripts.
- `bin/` contains local report commands.
- `fixtures/` and `tests/` capture catalog and DNS-forensics contracts.

## Read-only / Mutating Contract

Local reports are advisory and read-only. Router discovery can update only the
router auto catalog according to configured rules. Public repo catalog changes
remain manual and explicit.

## Public Commands

- `./modules/dns-catalog-intelligence/bin/domain-report`
- `./modules/dns-catalog-intelligence/bin/catalog-review-report`
- `./modules/dns-catalog-intelligence/bin/catalog-review-report --save`
- `./modules/dns-catalog-intelligence/bin/dns-forensics-report`
- Runtime-only router script: `/jffs/addons/x3mRouting/domain-auto-add.sh`

## Runtime Storage & Artifacts

- `configs/dnsmasq-stealth.conf.add`
- `configs/static-networks.txt`
- Router auto-discovered dnsmasq files.
- Local ignored journal: `docs/vpn-domain-journal.md`
- Local generated reports: `reports/`

## Dependencies On Other Modules

- Routing Core consumes generated rule-set inputs.
- Traffic Observatory and DNS forensics share device-label metadata.
- Secrets Management protects local/private metadata.

## Failure Modes

- Catalog drift between manual and router auto-discovered rules.
- Broad static CIDR rules that should be split or reviewed.
- DNS evidence missing because dnsmasq logs or snapshots are stale.
- Auto-discovered child domains already covered by broader suffixes.
- A failed or malformed list download leaves the existing candidate list in place.
  The updater accepts a successful download with at least one valid domain,
  stages it next to the cache and renames it only after validation. If no prior
  list exists, automatic additions still skip unconfirmed candidates.
  Exercise partial writes and retry with `python3 tests/test-operator-failures.py`.

## Tests

- `./modules/dns-catalog-intelligence/tests/test-catalog-review.sh`
- `./modules/dns-catalog-intelligence/tests/test-dns-forensics.sh`
- `./tests/run-all.sh`

## Related Docs

- `modules/dns-catalog-intelligence/docs/domain-management.md`
- `modules/dns-catalog-intelligence/docs/x3mrouting-roadmap.md`
- `modules/dns-catalog-intelligence/docs/stealth-domains-curation-audit.md`
- `modules/dns-catalog-intelligence/docs/ai-tooling-domains.md`
- [Google domain coverage and rollout verification](docs/google-domain-coverage.md)
