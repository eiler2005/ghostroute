# ADR 0013 — Separate release quality from traffic collection and display

Status — accepted for implementation. [Release criteria](../release-quality.md) · [Критерии выпуска](../release-quality-ru.md)

## Decision

The VPS collector keeps the single SQLite writer. Traffic Intelligence owns accounting and application grouping. Its isolated worker reads matching snapshot pairs. Console and the CLI consume the same private projection. The release report never controls routing, devices, model training or deployment.

```mermaid
flowchart LR
  R[Router · 5 min] -->|bounded evidence and receipts| C[VPS collector]
  C -->|TI accounting| S[(Console SQLite)]
  S -->|TI grouping before pagination| G[Console]
  C -->|v3 facts + evidence| W[Isolated TI worker]
  W --> I[Integrity]
  W --> N[Name proof · H/F]
  N --> A[Application catalog · A/H]
  I --> Q[Release Quality]
  N --> Q
  A --> Q
  Q --> H[(Private history)]
  H --> V[Versioned read model]
  V --> G
  V --> L[CLI]
```

The existing watcher owns immutable detailed archives, a bounded slot ledger and compact daily counts in its private output directory. It publishes by rename. Readers check generation, activation, schema and freshness. A crash between publications leaves a recoverable generation. A different worker revision cannot inherit the prior pass. No new mount, service, network permission, SQLite writer or USB log is needed.

The worker derives the release from its deployed revision. The underlying reader bundle, name proof, application mapping, classifier and policy have separate fingerprints. Record the router sampler revision separately during qualification. A shared destination or app hint cannot change verified domain bytes. Listing limits apply after application grouping. Version comparisons on different traffic are descriptive. A catalog change requires a paired replay and explicit manual approval.

## Решение

Единственную запись в SQLite выполняет сборщик на VPS. Библиотека Traffic Intelligence отвечает за учёт и группировку до ограничения строк интерфейса. Независимый процесс проверяет пары снимков и получает целостность, долю подтверждённых имён и долю приложений. Console и CLI читают одну подготовленную сводку. Изменения маршрутов и автоматическая выкладка исключены.

Штатный процесс хранит историю в своём закрытом каталоге. Публикация через переименование и проверка версии защищают от смешивания отчётов. После сбоя можно повторно сформировать представление без повторного учёта байтов. Для новой версии нужны собственные опросы. Дополнительная служба, запись на USB и прямой доступ анализатора к SQLite не нужны.

Версия анализатора определяется по развёрнутой ревизии. Отдельно записываются отпечатки кода получателя данных на VPS, проверки имени, каталога приложений, классификатора и правил оценки. Версию скрипта роутера сверяют отдельно при приёмке. Сравнение разных периодов описывает различия нагрузки. Влияние нового каталога проверяют на одних и тех же фактах, после чего оператор отдельно согласует обновление.
