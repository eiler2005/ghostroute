# GhostRoute modules · Модули GhostRoute

[System map](../docs/architecture.md#system-map) · [Схема системы](../docs/architecture.md#карта-системы) · [Commands and tests](../docs/operational-modules.md) · [Deployment](../ansible/README.md)

Start with the decision or output you want to change. Each link opens the module
that owns it. A module can ship a library, a command, or several services. For
example, the Console build includes Traffic Intelligence code and the independent
publisher runs on the VPS.

Выберите результат, который хотите проверить или изменить. Ссылки ведут к коду,
инструкциям и тестам. Границы поставки зависят от того, где исполняется код.
Например, у Traffic Intelligence есть отдельная служба на VPS и библиотека,
которую использует сборщик Console.

| Module | What it owns | Зона ответственности |
|---|---|---|
| [Routing Core](routing-core/README.md) | Router policy, ingress, egress and service recovery | Выбирает маршрут, обслуживает входы и восстанавливает службы роутера |
| [DNS & Catalog Intelligence](dns-catalog-intelligence/README.md) | DNS evidence and review of routing rules | Помогает проверять домены для правил маршрутизации |
| [Traffic Observatory](traffic-observatory/README.md) | Router samples, counters and the `traffic-facts` contract | Снимает показания и формирует проверяемые факты о трафике |
| [Traffic Intelligence](traffic-intelligence/README.md) | VPS accounting, attribution, publication and release quality | Считает объёмы, определяет домены и приложения, проверяет полноту и качество |
| [GhostRoute Console](ghostroute-console/README.md) | Collection queue, SQLite writer, desktop and mobile views | Ставит сбор в очередь, сохраняет историю, показывает готовые результаты |
| [Health Monitor](ghostroute-health-monitor/README.md) | Service health, local alerts and deployment checks | Проверяет доступность служб и риски перед изменениями |
| [Performance Diagnostics](performance-diagnostics/README.md) | Latency, loss and throughput investigations | Помогает найти причины задержек, потерь и низкой скорости |
| [Recovery & Verification](recovery-verification/README.md) | Verification, incident procedures and recovery | Проверяет состояние и описывает восстановление после сбоев |
| [Secrets Management](secrets-management/README.md) | Vault and repository hygiene | Отделяет секреты от кода и проверяет репозиторий |
| [Client Profile Factory](client-profile-factory/README.md) | Private client profiles and QR bundles | Готовит клиентские профили и QR локально |
| [Reality SNI Rotation](reality-sni-rotation/README.md) | Compatibility, rotation and rollback checks | Проверяет совместимость и порядок смены SNI |
| [GhostRoute Guard for Mac](mac-privacy-guard/README.md) | Optional local browser controls | Управляет правилами браузера на отдельном Mac |
| [Shared](shared/README.md) | Internal libraries used by multiple modules | Общие функции без отдельной службы |

## Trace a change · Как проверить изменение

| Symptom / Симптом | Start here / С чего начать | Check / Как проверить |
|---|---|---|
| Unexpected route · Неожиданный маршрут | [Policy](../docs/routing-policy-principles.md) → [channel](../docs/channels.md) | [Routing checks](../docs/privacy-assurance.md) |
| Old data · Данные отстают | [Publication](../docs/traffic-publication.md) · [Публикация](../docs/traffic-publication.md#ru) | [Collector schedule](ghostroute-console/docs/operator-runbook.md#collection-cadence) |
| Wrong totals · Расходятся суммы | [Measurement scope](../docs/traffic-types.md#dashboard-measurements) · [Что считаем](../docs/traffic-types.md#измерения-на-dashboard) | [Accounting and attribution](ghostroute-console/docs/data-pyramid.md#accounting-and-attribution-boundaries) |
| Falling coverage · Падает покрытие | [Release Quality](../docs/release-quality.md) · [Качество релиза](../docs/release-quality-ru.md) | [Catalog review](traffic-intelligence/README.md#private-catalog-review) |
| Incorrect display · Ошибка отображения | [Console](ghostroute-console/README.md#console-preview) | [Testing guide](../docs/testing.md) |

Use `bin/` for public commands, `router/` and `vps/` for runtime files, and
`docs/` for module runbooks. Reserve the top-level [scripts directory](../scripts/README.md)
for tools without a single module owner. See [ADR 0001](../docs/adr/0001-module-native-repo.md).
