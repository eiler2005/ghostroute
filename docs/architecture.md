# Архитектура GhostRoute

[System map](#system-map) · [Карта системы](#карта-системы) · [Модули](../modules/README.md) · [Каналы](channels.md) · [Хранение](#где-лежат-данные-о-трафике) · [Сбор и анализ](#observability-console-and-traffic-intelligence) · [Развёртывание](#ansible-deployment-boundaries)

## System map

![The router chooses a direct or managed exit. A separate path carries observations to the VPS and reports to Console.](assets/diagrams/ghostroute-overview-en.png)

Read each row from left to right. Home devices reach the router over LAN
or Wi-Fi. Remote clients enter through their configured channels. Routing Core uses
the client policy and destination to choose the exit. A direct connection can
still appear in a report on the VPS. The VPS retrieves its measurements
through a restricted, read-only interface.

Two jobs can publish at different times. A five-minute reader supplies recent
evidence to an isolated analyzer. The serialized collector uses the same
accounting contract and more sources to build history in SQLite. Both paths
serve Console without an operator laptop. If analysis stalls, the last
published report ages while the router keeps its forwarding policy. An
outage of a VPS that also carries traffic can affect connections using that exit.

[Follow a measurement](traffic-publication.md) · [Find the owning module](../modules/README.md) · [Locate stored data](#where-state-lives) · [Choose a deployment scope](#ansible-deployment-boundaries)

## Карта системы

![Роутер выбирает прямой выход или VPS. Наблюдения поступают в аналитику отдельно от соединений.](assets/diagrams/ghostroute-overview-ru.png)

**Пример.** Ноутбук загружает файл напрямую. Роутер видит соединение и снимает
показания счётчика. VPS позже забирает эти сведения для отчёта. Поэтому в Console
на VPS можно видеть прямые соединения, хотя содержимое файла через VPS не шло.
Для клиента с политикой полного выхода через VPS изменится путь файла.
Принцип измерения останется тем же.

```text
Соединение
  LAN / Wi-Fi ─────────┐
  удалённый клиент ────┴─► роутер ─► политика клиента и назначения
        через свой вход                    ├─► домашний выход ─► интернет
                                           └─► выход через VPS ─► интернет

Наблюдения                         Обработка на VPS
  роутер ─► счётчики и снимки ─┬─► свежие данные ─► качество ─► CLI и Console
                               └─► полный сбор ─► SQLite ─► история в Console

Управление
  оператор ─► проверка и выбор модуля ─► Ansible ─► роутер или VPS
```

Стрелки наблюдений обозначают движение данных. Запрос начинает VPS через
[отдельный сервисный ключ](console-router-ssh-access.md). Анализатор читает
снимки без сетевого доступа. Задержка публикации оставляет в отчёте прежнее
время измерения. Политику маршрутизации по результатам анализа он не меняет.
Отказ самого VPS может затронуть и выход в интернет, если этот узел также
обслуживает выбранный маршрут.

| Где выполняется работа | Кто отвечает | Что можно проверить |
|---|---|---|
| Роутер | [Routing Core](../modules/routing-core/README.md) и [Traffic Observatory](../modules/traffic-observatory/README.md) | [Путь пакета](#packet-flow), [показания и границы измерений](traffic-types.md#измерения-на-dashboard) |
| VPS, сетевой выход | Службы входа и выхода для выбранного канала | [Матрица маршрутов](#routing-matrix), [работоспособность](../modules/ghostroute-health-monitor/README.md) |
| VPS, аналитика | [Traffic Intelligence](../modules/traffic-intelligence/README.md) | [Время измерения, сверка интервалов и хранение](traffic-publication.md#ru) |
| VPS, сбор и интерфейс | [Console](../modules/ghostroute-console/README.md) | [Очередь и SQLite](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence), [вывод на компьютере и телефоне](../modules/ghostroute-console/README.md#console-preview) |
| Компьютер оператора | [Ansible](../ansible/README.md), [профили](../modules/client-profile-factory/README.md) и [восстановление](../modules/recovery-verification/README.md) | Проверки перед изменением и после него. Штатный сбор автономен |

Ниже уровни 0–3 описывают выбор маршрута. Они не задают порядок сбора
статистики и не соответствуют отдельным контейнерам.

![GhostRoute: домашние входы и выбор выхода](assets/diagrams/ghostroute-routing-ru.png)

[Редактируемые схемы маршрутов, запуска и восстановления](assets/diagrams/ghostroute-platform-ru.html)
· [English](assets/diagrams/ghostroute-platform-en.html) ·
[Инженерный план](routing-assurance-roadmap.md).

## Коротко

Канал A обслуживает автоматическую маршрутизацию домашних устройств и
домашний вход Reality. Для выбранных клиентов есть отдельные входы B и C.
У канала C проверен вариант C1-Shadowrocket с HTTPS CONNECT. Серверный
вариант C1-sing-box Naive готов, но его использование ограничено поддержкой
на стороне клиента. Подробности и версии собраны в [описании канала C](channel-c.md).
Канал M обслуживает отдельную политику регионального выхода. Старый WireGuard
сохранён для ручного восстановления и в штатном режиме выключен.

Channel anyT — production-вход AnyTLS/TLS для восьми закреплённых клиентских
импортов. Он использует отдельный `sing-box-atls`, общий смысл sensitive / managed /
direct правил и автоматическое восстановление своего процесса и INPUT-правил.

- Layer 0 — optional endpoint/client-side routing: device/client config может
  выбрать `DIRECT` или `MANAGED/PROXY` до входа в GhostRoute.
- Channel A — home-first router data plane: endpoint или LAN traffic попадает
  на home router. По умолчанию managed traffic уходит через выбранный Reality transport на
  VPS, а non-managed traffic идет через home WAN; выбранные домашние Wi-Fi/LAN
  устройства и выбранные Home Reality профили могут включать full-VPS override
  и отправлять весь internet-bound traffic через `reality-out`.
- Channel B — production selected-client lane в home-first форме:
  selected device подключается к отдельному домашнему XHTTP/TLS ingress, а
  роутер relays трафик дальше через local sing-box SOCKS c managed split: managed
  домены идут через Reality на VPS, non-managed домены уходят прямо в home WAN.
- Channel C — C1 home-first selected-client lane: selected device подключается
  к домашнему ingress, а router-side sing-box применяет тот же managed split,
  что и для других home-first каналов. C1-Shadowrocket uses HTTPS CONNECT for
  Shadowrocket compatibility and is not Naive. C1-sing-box uses sing-box Naive
  on the router, but requires an iOS client with outbound `"type": "naive"`.
- Channel M supports applications with regional egress requirements through an
  isolated service policy. It is not a client failover channel and does not
  use the managed split. Recovery has two modes: normal boot/recover is owned
  by the router runtime supervisor together with A/B/C/D, while the VPS/app
  side may request only Channel M on-demand recovery through the scoped
  supervisor command `channel-m-recover`.
- Channel anyT — отдельный home-first вход с проверкой TLS. Источник проекции —
  selected-client scope основной конфигурации; трафик не проходит через relay B.
  Клиентский транспорт AnyTLS не меняет transport managed-выхода роутера.

```text
Layer 0 endpoint/client routing
  -> optional rules on the endpoint:
       local/private/captive/trusted domestic -> DIRECT
       foreign/non-local/unknown/selected     -> MANAGED/PROXY
       FINAL                                  -> MANAGED/PROXY

Layer 1 managed channels
  Channel A -> endpoint -> home endpoint -> router -> managed egress
  Channel B -> endpoint -> VLESS+XHTTP+TLS -> home endpoint -> router -> managed egress
  Channel C -> endpoint -> C1-sing-box Naive or C1-Shadowrocket HTTPS CONNECT -> home endpoint -> router -> managed egress
  Channel D -> Karing/Naive -> home endpoint -> router Caddy forward_proxy@naive -> sing-box D SOCKS -> managed egress
  Channel anyT -> AnyTLS/TLS -> home endpoint -> separate sing-box-atls -> shared split
  Channel M -> isolated service policy -> approved regional egress

Layer 2 home router
  services-start
    -> ghostroute-runtime-supervisor.sh boot
    -> prepare runtime, register watchdog crons
    -> start/check sing-box before firewall ownership
    -> install the managed LAN FORWARD guard before REDIRECT refresh
    -> apply and verify LAN REDIRECT + managed UDP/443 DROP
    -> start/check dnscrypt, Channel B, Channel D, Channel M reverse
    -> reconcile enabled Channel anyT through its isolated controller
    -> delayed firewall stabilization after Merlin chain rebuilds

  LAN/Wi-Fi clients
    -> dnsmasq fills STEALTH_DOMAINS; static catalog loads VPN_STATIC_NETS
    -> br0 TCP nat REDIRECT :<lan-redirect-port>
    -> ASUS sing-box redirect inbound
    -> Channel A reality-out managed egress
    -> active managed egress
    -> Internet

  Selected LAN/Wi-Fi full-VPS clients
    -> reserved source IP match
    -> TPROXY to `channel-a-selected-lan-full-vps-in`
    -> local/private destinations stay local
    -> other internet destinations -> reality-out -> active managed egress
    -> Internet

  Remote QR clients
    -> home public IP :<home-reality-port>
    -> ASUS sing-box Reality inbound
    -> managed split:
         STEALTH_DOMAINS/VPN_STATIC_NETS -> Reality outbound to active managed egress
         other destinations              -> direct-out via home WAN

  Selected Home Reality full-VPS profiles
    -> home public IP :<home-reality-port>
    -> ASUS sing-box Reality inbound
    -> auth_user selected full-VPS rule before managed split
    -> local/private destinations stay direct
    -> other internet destinations -> reality-out -> active managed egress

  Channel B selected device-client traffic
    -> VLESS+XHTTP+TLS profile to home public IP :<home-channel-b-port>
    -> router local Xray Channel B ingress
    -> local sing-box SOCKS inbound
    -> managed split (same rule-sets as Channel A)
    -> Channel A Reality outbound to active managed egress
    -> Caddy :443 -> Xray Reality inbound
    -> Internet

  Channel C1-sing-box selected device-client traffic
    -> Naive/HTTPS-H2-CONNECT-like profile to home public IP :<home-channel-c-public-port>
    -> router sing-box Naive inbound `channel-c-naive-in`
    -> managed split (same rule-sets as Channel A)
    -> Channel A Reality outbound to active managed egress
    -> Caddy :443 -> Xray Reality inbound
    -> Internet

  Channel C1-Shadowrocket compatibility traffic
    -> HTTPS CONNECT/TLS profile to home public IP :<channel-c-shadowrocket-public-port>
    -> router sing-box HTTP inbound `channel-c-shadowrocket-http-in`
    -> managed split (same rule-sets as Channel A)
    -> Channel A Reality outbound to active managed egress
    -> Caddy :443 -> Xray Reality inbound
    -> Internet

  Channel M -> isolated service policy -> approved regional egress

Layer 3 VPS
  -> remote egress for selected managed traffic
  -> policy-split DNS egress for managed foreign names
  -> sites see VPS IP for managed traffic
```

## Аварийное переключение managed-выхода

Опциональный контроллер на роутере проверяет `backup_reality` каждые пять минут.
После 30 минут непрерывно наблюдаемых общих отказов он останавливает основной
профиль, проверяет холодный `backup_reality_emergency` и включает его при успехе.
Два профиля одновременно не подключаются, включая диагностику. Работа контроллера
не зависит от Mac, Ansible или Console.

```mermaid
flowchart TB
    Clients["LAN / Home Reality / B / C / D / anyT / Snell"] --> Policy["Домашний роутер: существующая split-политика"]
    Policy --> Direct["Обычные назначения → домашний WAN"]
    Policy --> Selected["Managed и совпадающий sensitive-out: один выбранный профиль"]
    Selected --> Exit["backup_reality ИЛИ backup_reality_emergency"]
    Monitor["Контроллер на роутере<br/>проверка каждые 5 минут"] -. "наблюдение активного выхода" .-> Selected
    Monitor -. "30 минут общего отказа<br/>остановка → проверка → включение" .-> Exit
    Separate["Channel M: отдельная политика"] --> Regional["Независимый региональный выход"]
```

Это смена backend общего выхода, а не переключение между клиентскими каналами.
LAN REDIRECT, управляемый DNS, каталоги, split-правила и выданные QR сохраняются.
Проекции anyT/Snell и активного Amn перезапускаются последовательно; выключенный
Amn не включается. Channel M остаётся вне этой процедуры.

Отсутствие домашнего WAN, остановленный локальный прокси и частичный отказ
проверок сбрасывают таймер. Проверка резерва включает native-запросы, HTTPS,
страницу приложения, вход, API и внешний выход. Ответ служебного edge URL сам по
себе недостаточен. При отказе резерва восстанавливается прежний профиль; при
прерывании перехода recovery-процессы ждут восстановления согласованного состояния.
Успешно включённый резерв остаётся выбранным до ручного возврата.

Период опроса и длительность проверок добавляются к 30-минутному таймеру;
это не обещание переключения ровно через 30 минут от начала сбоя.
[Схема состояний, команды и восстановление](../modules/routing-core/docs/emergency-egress.md).

## Channel anyT — рабочий дополнительный вход

`Shadowrocket → AnyTLS / проверенный TLS / TCP → домашний sing-box-atls`.
Далее sensitive-совпадения идут через `sensitive-out`, остальные managed — через
выбранный `reality-out`, обычные назначения — через домашний `direct-out`.
Политика проецируется из `channel-b-relay-socks`, но B не является relay этого
канала. Full-VPS overrides отдельных клиентов A не наследуются.

Контроллер владеет только отдельным процессом, watcher и цепочкой `GR_ATLS_IN`
с TCP-port-scoped INPUT jump. Постоянные файлы находятся в
`/opt/etc/ghostroute-anytls/`, volatile state — в `/tmp/ghostroute-anytls/`.
Boot supervisor, firewall hook и минутный cron вызывают reconcile. Watcher
проверяет входные данные раз в две секунды; при обнаружении изменения закрывает
старую проекцию до её проверки и восстановления. Это восстановление с возможным
перерывом, без автоматической смены backend.

Все восемь выданных QR и первые два исходных импорта сохраняются по
[production-контракту](../AGENTS.md#channel-anyt-protected-production-contract).
Пароли, QR и manifest утверждения хранятся только в приватном bundle и
зашифрованной копии. Общий deploy gate автоматически сверяет QR/Config и настройки с manifest,
проверяет recovery/INPUT и HTTPS-запрос через anyT. Реальная клиентская приёмка
остаётся отдельной проверкой. Подробности DNS, UDP, статусов, тестов и отката — в
[runbook anyT](../modules/routing-core/docs/channel-anytls-lab.md).

## Channel Amn — отдельный home-first тестовый вход

![Channel Amn: домашний вход и выбор sensitive, managed или direct выхода](assets/diagrams/channel-amn-traffic-ru.png)

Channel Amn добавляет путь `iPhone → AmneziaWG → домашний роутер`. На роутере
userspace-движок передаёт пакеты отдельному `sing-box-amn` с gVisor TUN и
проекцией действующей managed/sensitive-политики. Чувствительные сайты используют
`sensitive-out → hermes_vps`, остальные managed — выбранный Reality egress,
non-managed — домашний WAN. Основной sing-box, каналы A/B/C/D/M и legacy cold
fallback сохраняют своих владельцев.

На writable Entware хранятся файлы `/opt/etc/ghostroute-amn/`; в
`/tmp/ghostroute-amn/` — PID, lock, журналы и снимок активных настроек. Этот lab
запускается вручную и пока не включён в boot/firewall supervisor. В штатном
состоянии Amn отключён; его настройки и QR сохранены. Он не нужен для работы anyT.

Пользовательские идентичности называются **Channel Amn 01–08**; диагностический
peer отделён. Первый слот сохраняет ключи проверенного подключения. Дополнение
peer-набора через `sync-peers` меняет только записи движка Amn, без рестартов и
смены существующих импортов. QR и ключи находятся на control Mac в игнорируемом
`ansible/out/channel-amn/`. См. [runbook Amn](../modules/routing-core/docs/channel-amn-research.md)
и [экспорт восьми профилей](../modules/client-profile-factory/docs/client-profiles.md#channel-amn-eight-named-clients).
Отдельные схемы [процессов и хранения](assets/diagrams/channel-amn-runtime-ru.png)
и [управления профилями](assets/diagrams/channel-amn-profiles-ru.png) доступны также
в редактируемом HTML: [русский](assets/diagrams/channel-amn-architecture.html)
и [English](assets/diagrams/channel-amn-architecture-en.html).

## Криптографические границы

![Сеансовые ключи, подписи и восстановление](assets/diagrams/ghostroute-pq-ru.png)

Гибридный обмен защищает сеансовые ключи. Для строгого TLS 1.3 требуется
`X25519MLKEM768`, и предложение только `X25519` отклоняется. Проверка
имени и сертификата отдельно удостоверяет, с кем устанавливается сеанс.
Нынешние публичные подписи ECDSA остаются классическими независимо от
согласованного обмена. A использует отдельное закрепление REALITY, а Amn
остаётся AWG 3.1 с индивидуальными PSK.

В управлении гибридный обмен и подписи хоста и клиента проверяются
независимо. Композитные подписи работают на выделенных SSH-путях до ASUS
и обоих VPS и в рабочем обратном туннеле M. Штатные пути восстановления
и внешний транспорт учитываются отдельно. Публичный HTTPS M проверяется
от разрешённого источника до фактического слушателя и не подменяется
проверкой обратного туннеля.

[ADR о разделении обмена и подписи](adr/0012-separate-post-quantum-transport-and-identity.md)
· [Результаты и остаточные риски](post-quantum-status.md)

## Where state lives

The normal storage layout assumes a writable USB drive. Two separate SQLite
databases serve different purposes. A completed VPS import survives a router
restart. An observation still held only in router RAM can be lost.

| Location | Contents | Lifetime and owner |
|---|---|---|
| Router RAM | Bounded flow, DNS and route observations | [Traffic Observatory](../modules/traffic-observatory/README.md#lan-detail-in-ram) rotates the windows. A reboot clears them. |
| Router USB | Entware, service files and logs, counter history, isolated-channel SQLite, JSONL export and cursors | [Channel intervals and gaps](maintenance-and-retention.md#what-can-be-cleaned) expire after eight days. Services manage their own logs. |
| VPS, Console SQLite | Imported facts, client history and prepared totals | [Retention by table](maintenance-and-retention.md#console-traffic-policy) ranges from short-lived detail to 14 days of history and 31 days of daily budget totals. |
| VPS, private quality history | Verified intervals, detailed reports and compact daily counts | [Traffic Intelligence](traffic-publication.md#daily-checks) retains seven days of detail and daily summaries for comparisons up to 90 days. |
| VPS, private [recognition diagnostics](../modules/traffic-intelligence/docs/opportunities.md) | Verified feed and quality history → reasons, candidate scenarios and anonymous mail and UDP estimates | The reader retains up to 288 polls over 24 hours. Exact names are restricted to operator review. Estimates stay outside routing, release scores and Console. |
| [Native primary day](../modules/traffic-observatory/docs/guarded-dns.md#native-primary-day) | Router RAM → normal evidence → existing VPS analyzer | Temporary replacement of the additional Python DNS reader. The event listener reuses the established publisher and validates TLS against connection starts. Healthy 30-second checkpoints may survive pressure. A 15-minute pause affects only the extra collection. Automatic rollback after one day or a health failure. |
| [Optional name comparison](../modules/traffic-intelligence/docs/names-pilot.md) | Router RAM → time-limited reader → offline catalog on the VPS | The paired day alternates fallback DNS and TLS. The VPS checks stream continuity for two further intervals and compares four variants on identical flow bytes. Earlier trials can include QUIC. The pilot stores aggregates only. |

## Управление и хранение состояния

### Где лежат данные о трафике

При штатной работе на USB и VPS находятся две разные базы SQLite. После
перезагрузки роутера уже принятая история сохраняется на VPS. Потеряться
могут наблюдения, которые оставались только в оперативной памяти.

| Место | Что хранится | Что важно при обслуживании |
|---|---|---|
| RAM роутера | Ограниченные окна потоков, DNS и маршрутов | Перед перезагрузкой проверьте время последнего успешного импорта. |
| USB роутера | Entware, файлы и журналы служб, история счётчиков, SQLite отдельных каналов | База, JSONL и позиции чтения связаны. [Интервалы и пропуски](maintenance-and-retention.md#what-can-be-cleaned) хранятся восемь дней. У журналов служб свои сроки. |
| [Суточная замена сборщика DNS](../modules/traffic-observatory/docs/guarded-dns.md#нативный-сборщик-на-сутки) | RAM роутера → штатные данные → анализатор VPS | Нативный сбор DNS и проверка TLS в обработчике соединений. Проверенные отрезки по 30 секунд сохраняются при нагрузке. Пауза на 15 минут касается только дополнительного сбора. По завершении или при сбое возвращается предыдущий сборщик. |
| SQLite на VPS | Импортированные факты, история и готовые итоги Console | Подробности удаляются раньше. [Сводки](maintenance-and-retention.md#console-traffic-policy) доступны до 14 дней, суточные итоги для бюджета — до 31 дня. |
| Отдельная история качества на VPS | Подтверждения опросов, отчёты и суточные суммы | [Подробности за семь дней](traffic-publication.md#ежедневные-проверки) и сравнение по сводкам за 14, 30 и 90 дней. |
| VPS, закрытый [разбор распознавания](../modules/traffic-intelligence/docs/opportunities.md#ru) | Из проверенных наблюдений и журнала качества получаем причины пропусков, оценку кандидатов и обезличенные объёмы почты и UDP | Сохраняются до 288 опросов за сутки. Имена доступны только оператору. Оценки не меняют маршруты, показатели релиза и данные Console. |
| [Проверка имён](../modules/traffic-intelligence/docs/names-pilot.md#ru) | RAM роутера → временный доступ → локальные справочники VPS | В суточной проверке чередуются резервный DNS и TLS. VPS проверяет продолжение потока ещё в двух интервалах и сравнивает четыре варианта на одних и тех же байтах. Прежние режимы допускают QUIC. В отчёте остаются агрегаты. Основные сводки и Console независимы от пилота. |

### Доступ и резервные копии

Публичный Git хранит код, шаблоны и схемы; Vault, рабочие профили и recovery-архивы
остаются на control machine в приватных путях. Файловая копия роутера и локальные
пробники не являются вторым работающим экземпляром production-инфраструктуры.
Независимая зашифрованная копия проверяется обратным скачиванием, хешем и
расшифровкой по [backup runbook](../modules/secrets-management/docs/vault-offsite-backup.md).
Точные места хранения и результаты приёмки остаются в локальной инвентаризации.

Оператор и Console используют разные ключи доступа к роутеру. Административный
ключ хранится на Mac; ключ Console на VPS ограничен принудительной командой
чтения отчётов на самом роутере, без shell, загрузки файлов и SSH-forwarding.
Ограничитель и проверенный список запросов хранятся в JFFS, публичные ключи —
в текущей и постоянной конфигурации Merlin. Состояние подтверждений тревог
Console хранится на VPS. См. [миграцию ключей и откат](console-router-ssh-access.md).

![Управление роутером и передача журналов в приватный архив](assets/diagrams/ghostroute-management-ru.png)

Для обычного входа Mac подключается по Tailscale к Dropbear в прошивке Merlin.
Правило на `tailscale0` разрешает новый SSH-вход только с приватного IPv4-адреса
операторского Mac. Оно пропускает ответы на установленные IPv4-соединения,
отбрасывает остальные входящие пакеты и блокирует пересылку с этого интерфейса.
Роутер не объявляет в Tailscale маршрутов к домашней сети или выход в интернет.

При сбое Tailscale доступны прямой SSH по домашней LAN и два пути через VPS.
На WAN роутера SSH разрешён от двух фиксированных источников. Бастион на
`hermes_vps` и отдельный публичный порт на `primary_vps` допускают пересылку
только к SSH роутера. Операторский ключ остаётся на Mac. Обратный туннель
Channel M обслуживает приложения и имеет свой ключ и жизненный цикл.

Штатный syslog Merlin отправляет события по UDP через Tailscale. Приёмник
rsyslog на VPS принимает их только от этого роутера. У root есть доступ к
текущему журналу и ежедневным архивам за период до 30 дней.
[Проверка входа, резерва и журналов](router-management-access.md) ·
[Редактируемая схема](assets/diagrams/ghostroute-platform-ru.html#management)

В основном режиме Entware, `/opt/etc` и постоянные служебные данные лежат на
writable USB/ext4. Firmware SSH и JFFS hooks обеспечивают управление и загрузку;
RAM хранит процессы и сетевое состояние. При временном read-only восстановлении
выбранные каталоги `/opt` подменяются writable-копиями в RAM из JFFS seed.
После восстановления writable USB этот bridge отключается; старый seed можно
сохранить для явного rollback. См.
[процедуру замены USB](../modules/recovery-verification/docs/usb-replacement.md).

Протоколы и реализации перечислены в
[матрице каналов](channels.md#protocols-and-implementations): VLESS — протокол,
Xray и sing-box — программы. В частности, HTTPS CONNECT вход C1-Shadowrocket и
его последующий VLESS/Reality выход на VPS относятся к разным участкам пути.

### Как сокращается запись статистики на USB

В основном режиме сборщик изолированных каналов раз в пять минут сохраняет
пакет показаний в SQLite. При неизменных событиях он сравнивает содержимое
JSONL с ожидаемой выгрузкой и пропускает лишнюю замену файла. Читатель
канала D обновляет позицию после обработки строк или раз в сутки при простое.
Рабочие журналы служб по-прежнему принадлежат своим процессам.

![Рабочий сборщик пишет пакет в SQLite и публикует изменения. Отдельная часовая проверка хранит минутные данные в RAM и сохраняет накопительную сводку на USB.](assets/diagrams/ghostroute-usb-polling-ru.png)

Сверху показан рабочий цикл. Снизу показана отдельная проверка всего
накопителя. Сроки сохранения сводки плановые. При нагрузке измеритель
откладывает запись и явно отмечает неподтверждённую часть ряда.
[Сценарии сбоя, лимиты памяти и критерии проверки](../modules/traffic-observatory/docs/usb-polling-ru.md)
· [Карта хранения](router-runtime-map.md#storage-ownership-and-operating-modes).

### How the sampler reduces USB writes

The isolated-channel sampler commits a five-minute batch of counter readings
to SQLite. On a quiet poll it checks the expected JSONL content and skips
an identical export. The Channel D reader advances its cursor with new
records and refreshes a quiet cursor daily. Services keep their working logs.

![The channel sampler writes a batch to SQLite and publishes changes. A separate one-hour drive check keeps minute rows in RAM and saves a cumulative checkpoint.](assets/diagrams/ghostroute-usb-polling-en.png)

The upper row shows the regular sampler. The lower row shows a separate
whole-device check. Checkpoint times are targets. The observer defers writes
under load and reports any unconfirmed tail.
[Failure handling, memory limits and acceptance](../modules/traffic-observatory/docs/usb-polling.md)
· [Storage map](router-runtime-map.md#storage-ownership-and-operating-modes).

## Layered Architecture

### Layer 0 — Endpoint / Client-Side Routing

Layer 0 is optional and lives on the endpoint device. Any client app or system
VPN profile that supports rule-based routing can decide whether a request goes
`DIRECT` or into a GhostRoute managed channel.

The production policy is country-neutral in the public docs:

```text
local/private/captive/trusted domestic -> DIRECT
foreign/non-local/unknown/selected     -> MANAGED/PROXY
FINAL                                  -> MANAGED/PROXY
```

Shadowrocket on iPhone/iPad/MacBook is the primary current example: its config
can use domain, IP, GEOIP and rule lists as the first routing layer. This is an
example implementation of Layer 0, not an Apple-only architecture constraint.
Country suffixes, GEOIP datasets and trusted service lists belong to deployment
profiles, not this general architecture document.

### Layer 1 — Managed Channels

Layer 1 is the set of managed paths selected by Layer 0 or by explicit local
choice. Channel A, B and anyT are production paths with different client scopes.
Channel C is split into C1-sing-box Naive and C1-Shadowrocket compatibility:

```text
Channel A: endpoint -> home endpoint -> router -> managed egress
Channel B: endpoint -> VLESS+XHTTP+TLS -> home endpoint -> router -> managed egress
Channel C1-Shadowrocket: endpoint -> HTTPS CONNECT/TLS -> home endpoint -> router -> managed egress
Channel C1-sing-box: endpoint -> Native Naive -> home endpoint -> router -> managed egress
Channel anyT: endpoint -> AnyTLS/TLS -> home endpoint -> isolated policy -> managed egress
```

Channel A/B/C/D/anyT are home-first for managed traffic: the first network sees
endpoint -> home endpoint, not endpoint -> VPS. The VPS provider sees the home
router as the source for managed traffic.

Channel M supports applications with regional egress requirements through an
isolated service policy. It is authenticated and separate from A/B/C client
routing.

### Channel C/D and anyT TLS prerequisite

Channel C and Channel D are separate selected-client lanes, but both require a
currently valid public TLS certificate for every enabled home listener. The
production source is the router's ASUS ACME certificate
(`channel_c_home_tls_source: asus_acme`); Channel D inherits that source unless
it is explicitly configured otherwise. A deploy is allowed only when the
selected source is current and matches the listener hostname. Checking a PEM on
disk alone is insufficient: the C1-Shadowrocket and Channel D listeners must
also serve the current certificate after reload.

The router runtime owns this lifecycle. It synchronizes changed source
material atomically, reloads only the affected C/D listener, and runs a daily
renewal *check*. Public ACME certificates have a short maximum lifetime; the
daily job does nothing while more than the renewal threshold remains. Only a
near-expiry renewal temporarily exposes the narrowly scoped WAN HTTP-01
challenge rule, and cleanup removes that rule whether issuance succeeds or
fails. This TLS maintenance does not change Channel A, B or M routing, DNS,
firewall ownership, profiles, or managed-egress selection.

Channel anyT consumes the configured certificate/key files from this existing
TLS lifecycle; it does not run a separate ACME issuer. Its own input watcher
detects file changes and reconciliation restarts only anyT. Verify the certificate
served by its public listener after renewal, as well as C/D, without changing
the issued TLS server name or disabling certificate validation.

### Layer 2 — Home Router

The home router terminates home-based channels and applies routing and DNS
policy. It owns dnsmasq/ipset classification, sing-box REDIRECT, optional
Channel A selected full-VPS TPROXY for home Wi-Fi/LAN devices, home Reality
ingress with optional selected `auth_user` full-VPS rules, Channel B home
ingress relay, Channel C1 Naive ingress, and the selected Reality outbound to VPS.
Channel anyT terminates its verified TLS listener in a separate process and
projects the reviewed selected-client split; its controller owns scoped recovery.
Router policy may either split managed/non-managed destinations or, for selected
Channel A full-VPS sets, send internet-bound traffic through `reality-out`.

```mermaid
flowchart LR
    lan[LAN / Wi-Fi IPv4] --> classify[DNS classification + managed ipsets]
    classify --> nat{Managed TCP REDIRECT present?}
    nat -- yes --> redirect[Channel A sing-box REDIRECT]
    nat -- no --> guard[First FORWARD rule: managed egress guard]
    guard -- managed TCP / UDP 443 --> drop[DROP: no direct home-WAN fallthrough]
    guard -- other traffic --> wan[Home WAN direct]
    redirect --> policy{Router route policy}
    mobile[Home Reality / B / C / D ingress] --> policy
    anyt[Channel anyT: isolated ingress] --> anytpolicy[anyT policy projection]
    amn[Amn lab: retained, disabled] -.-> amnpolicy[Amn policy if explicitly started]
    policy -- sensitive sites --> sensitive[sensitive-out → hermes_vps]
    policy -- other managed --> managed[reality-out → active managed VPS]
    policy -- non-managed --> wan
    anytpolicy -- sensitive sites --> sensitive
    anytpolicy -- other managed --> managed
    anytpolicy -- non-managed --> wan
    amnpolicy -- sensitive sites --> sensitive
    amnpolicy -- other managed --> managed
    amnpolicy -- non-managed --> wan
    service[Channel M service policy] --> regional[Approved regional egress]
```

The guard is installed early by `firewall-start` and is the first `FORWARD`
jump. It drops direct LAN/Wi-Fi IPv4 forwarding for destinations already in the
managed ipsets if TCP REDIRECT is absent; managed UDP/443 remains blocked during
rule refresh. Other UDP protocols are outside this guard. It does not classify
unknown destinations or cover traffic before the firewall hook runs. See
[routing policy principles](routing-policy-principles.md#invariants)
for the DNS, hidden-hostname and IPv6 boundaries. Mobile ingress, anyT, Amn and
Channel M keep their separate route owners.

Channel M supports applications with regional egress requirements through an
isolated service policy.

### Layer 3 — VPS

The VPS is remote egress for managed traffic and selected full-VPS traffic.
Sites and checkers see the VPS IP for managed catalog matches and for selected
Channel A full-VPS internet-bound traffic; non-selected non-managed traffic
selected as `DIRECT` or home-WAN direct does not use the VPS egress.

The `active managed egress` behind `reality-out` is an operator-selected backend
(primary owned VPS, Vault-backed backup Reality provider, or an owned Hermes
clone VPS) chosen via `./modules/routing-core/bin/managed-egress-mode`. Swapping
the backend does not change the route contract, client profiles, or Channel
D/M behavior. See
[managed-egress-failover-roadmap.md](managed-egress-failover-roadmap.md).

### Sensitive sites mode / Режим чувствительных сайтов

An optional destination override precedes the general managed rules:
`configs/sensitive-domains.txt -> sensitive-out -> hermes_vps`. It serves
Claude/Anthropic, OpenAI/ChatGPT, Gemini, AI Studio/API and NotebookLM with one
owned egress while other managed destinations keep the selected `reality-out`
backend. It applies equally after LAN, Home Reality and B/C/D ingress, including
selected full-VPS traffic; Channel M is excluded. D's backend pin remains the
default for its other managed destinations. Public ingress and client imports
are unchanged. The feature is opt-in via `vault_router_sensitive_sites_enabled`.

The experimental `vault_router_sensitive_telegram_enabled` extension reuses this
egress for Telegram's reviewed domains and native IPv4 connections. Its domains
come from `configs/sensitive-telegram-domains.txt`; its CIDRs are derived from
the Telegram section of the shared static catalog. It requires the base mode,
keeps the same inbound scope and M exclusion, and reaches Amn through an explicit
policy refresh. Disable only this switch to end an operator-reviewed trial;
there is no automatic expiry or change to the AI policy.
Promotion requires sustained real-client evidence, beyond technical smoke tests.

The router sniffs HTTP/TLS before general catch-all rules to classify LAN
REDIRECT connections. Matched sensitive destinations have no direct fallback;
automatic backend changes are limited to the explicitly enabled cold emergency
pair described above. Independently pinned profiles are not silently moved.
Hidden hostnames, client-side bypasses and shared third-party
resources limit the guarantee; this is not a universal application kill switch.
See [Sensitive sites mode](../modules/routing-core/docs/sensitive-sites-mode.md)
for the catalog, shared Google auth tradeoff, evidence and rollback procedure.

Policy-split managed DNS is generated on the router and normally uses the
router-local dnscrypt listener. dnscrypt sends upstream DoH through sing-box
SOCKS and `reality-out`, so the protected path remains Reality-backed without
depending on a separate VPS resolver leg. If the optional VPS Unbound resolver
is enabled for private diagnostics, it is intentionally not public: public
`53/tcp,udp` stays denied.

That router-local dnscrypt listener is a shared dependency for LAN/Wi-Fi
managed DNS and for home-first mobile Channels A/B/C/D after they reach the
router. If `127.0.0.1:<dnscrypt-port>` disappears, the failure can look like a
multi-channel routing outage even though sing-box/Xray/Caddy listeners and
iptables are still present. The boot owner is
`/jffs/scripts/ghostroute-runtime-supervisor.sh`: `services-start` launches it
once, and it registers cron jobs plus targeted recovery for sing-box, dnscrypt,
Channel B, Channel D and Channel M reverse. It also treats firewall state as a
runtime invariant: after sing-box owns its listeners, the supervisor applies
`firewall-start` / `stealth-route-init.sh`, verifies the managed LAN guard, LAN
REDIRECT and managed UDP/443 DROP rules, retries if they are incomplete, and
performs a delayed post-boot stabilization pass because Merlin can rebuild chains after
`services-start` has already fired. The production DNS guardrail is
`/jffs/scripts/dnscrypt-watchdog.sh`: cron checks the listener every minute and
restarts only dnscrypt-proxy, leaving Channel A/B/C/D/M ownership untouched.
The dnscrypt init script and runtime supervisor set
`vm.overcommit_memory=1` before startup; strict overcommit can make Entware's Go
`dnscrypt-proxy2` fail before configuration parsing after reboot.
The `sing-box` init path is also reboot-hardened: pidfile and `pidof` results
are accepted only when the process is live and not zombie, because a stale
post-boot zombie can otherwise block the LAN REDIRECT, Home Reality and
router-local SOCKS listeners from starting.
Channel M is service-only direct-out and does not use the managed DNS split.

### Observability, Console And Traffic Intelligence

[Publication and recovery](traffic-publication.md) · [Публикация и восстановление](traffic-publication.md#ru) · [ADR 0013](adr/0013-release-quality.md)

| Path | Inputs and work | Result | If delayed |
|---|---|---|---|
| Recent evidence | The [reader](../modules/traffic-intelligence/vps/fresh-pair.py) checks status around each five-minute read of LAN and DNS observations. The [watcher](../modules/traffic-intelligence/bin/traffic-watch.mjs) validates the pair each minute. | Recent evidence, types and [Release Quality](release-quality.md) for Console and CLI | The last valid pair keeps its timestamp. Missing receipts prevent admission. |
| History | The [collector](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence) serializes imports. The [accounting library](../modules/traffic-intelligence/lib/accounting/) reconciles counters, groups facts and prepares windows. | One SQLite writer, client totals and historical detail | The last published window remains visible while the next run completes. |
| Presentation | The server selects a period and client from prepared results. | Desktop and mobile show the same measurement for equivalent filters. | Compare the observation time with the last completed import before diagnosing the UI. |

[Критерии выпуска](release-quality-ru.md) разделяют полноту данных,
распознавание имён и приложений. [Пример расчёта](traffic-publication.md#пример-расчёта)
показывает, почему у трёх показателей покрытия разные значения.

The VPS collector serializes jobs and [measures the stages](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence).
Traffic Intelligence replaces the hourly summary in one transaction. Each
route evidence layer checks repaired totals and enrichment before skipping
unchanged rows. The update timestamp records the last change to that row.
Use publication and observation times to assess freshness.

Сборщик на VPS выполняет задания по очереди и измеряет длительность этапов.
Traffic Intelligence обновляет часовую сводку одной транзакцией. На всех
пяти уровнях агрегации повторная запись пропускается после сверки итогов и
обогащения. Время изменения строки может остаться прежним. Для проверки
свежести нужны время наблюдения и время публикации.

The Console traffic views read prepared data. The server applies filters,
sorting and pagination. Traffic Intelligence owns byte totals and attribution.
Settings and audited actions have [separate access rules](ghostroute-console-architecture.md).
An application label cannot change routing policy.

[Console v2](ghostroute-console-architecture.md#console-v2-presentation) renders
the same prepared data in 13 desktop and 10 mobile views. URL filters and row
selection scope the read on the server. Snapshot freshness and alarm state are
independent of the traffic period. The redesign leaves the JSON APIs, collector
jobs, SQLite schema and routing ownership unchanged. A Console UI release
pairs the application build with the public mobile stylesheet from the same
Git revision. See the [release and rollback procedure](../modules/ghostroute-console/docs/operator-runbook.md#console-ui-release-and-git-rollback).

Client counters measure volume. Flow samples supply partial destination and
application detail for the selected window. Counting both together would
duplicate traffic. [Console attribution rules](../modules/ghostroute-console/docs/data-pyramid.md#dns-on-repeated-samples)
cover repeated observations, DNS expiry and ambiguous destinations.

The [test architecture](../modules/ghostroute-console/docs/testing.md)
follows the same boundaries. Data checks exercise SQLite and server-side
selectors without a browser. GUI checks compare rendered pages with API
responses for equivalent queries. Release acceptance also verifies current
production snapshots, performance and public mobile delivery.

#### Full collection and accounting

The following path traces a full import. The [five-minute feed](traffic-publication.md#two-clocks)
can publish during this work without writing to SQLite.

```text
router, between polls where supported
  kernel NEW / DESTROY events → one private RAM batch per LAN baseline
  DHCP-scoped DNS exchanges (router or direct public resolver) → TTL-limited RAM evidence
  visible TLS / QUIC names → original connection tuple and start in RAM
router, every 5 minutes
  LAN snapshot + validated event batch → flow deltas (RAM, up to 12 MiB)
  bounded connection IDs and start times → optional DNS continuity hint
  DNS questions + tagged answers and route-log observations (RAM, up to 4 MiB each)
              + LAN, Home Reality and isolated-channel counter deltas
        ↓
traffic-evidence --json
        ↓
traffic-facts --json --with-evidence
  one pull, two snapshots, factual contract v3
  bytes == via_vps_bytes + direct_bytes + unknown_bytes
        ↓
Traffic Intelligence accounting library in the VPS collector
  traffic_facts, traffic_dns_links, normalized_flows, flow_sessions,
  eligible client_traffic_5min -> hourly -> daily, DNS rollups
        ↓
Prepared traffic windows in the existing SQLite database
  destination_enrichment + dry-run decision_candidates
  separate domain and application coverage for measured flow bytes
        ↓
UI / reports / review surfaces

Separate bounded fallback for windows without facts
  last LAN flow sample → six-hour traffic-rollup-snapshot
                       → traffic-rollup-export --json → router_rollups
```

`traffic-report` is a debug/operator wrapper and is not a Console machine
source. Channel A/B/C routing and managed-domain logic are unchanged by the
observability pipeline; router-side evidence collectors remain read-only and
never mutate dnsmasq, ipset, sing-box, iptables or route rules.

![Traffic evidence and the two release thresholds](assets/diagrams/ghostroute-traffic-coverage-en.png)

### Внешний и локальный трафик

![Три независимых измерения трафика](assets/diagrams/ghostroute-network-boundary-en.png)

Счётчик WAN показывает объём на внешнем интерфейсе в обоих направлениях.
Локальный счётчик учитывает видимую пересылку IPv4 между устройствами
домашнего моста один раз на стороне отправителя. Обмен внутри коммутатора
или точки доступа может обходить этот счётчик. Для внешнего и локального
трафика Console получает отдельные значения и границы интервалов через
`traffic-summary`. У приложений, доменов и клиентов остаётся свой источник
`traffic-facts` v3. Суммировать эти представления нельзя.

[Источники, ограничения и откат](../modules/traffic-observatory/docs/traffic-observability.md#internet-and-local-network-counters).

[Диагностика на роутере](../modules/traffic-observatory/docs/traffic-lab.md)
сравнивает счётчики соединений и метки ASUS и nDPI в оперативной памяти.
Пятиминутные наблюдения DNS и начала соединений хранятся отдельно от
коротких проб классификаторов. Данные пилота не входят в расчёт объёма
Console. При остановке пилота штатный сбор продолжается.

В режиме `install-trial` пять снимков ограничивают четыре пятиминутных
интервала. Последний снимок завершает сбор. Планировщик пропускает чтение
журнала прокси и самостоятельные пробы классификаторов. Для сравнения
сохраняются время наблюдения и причины пропусков. Подтверждённое имя
соединения может пережить досрочное завершение наблюдателя только при
повторной проверке владельца, потока и счётчиков. Срок DNS не продлевается.

[Суточная статистика клиентов](../modules/traffic-observatory/docs/traffic-lab.md#client-intervals-in-ram)
использует счётчики обоих направлений и идентификатор соединения из одной
записи ядра. Смена владельца адреса начинает новый отсчёт. Сборщик сохраняет
интервалы в RAM. На машине оператора каталог приложений обрабатывает только
подтверждённые имена. Короткие замеры Flow Cache и nDPI служат для сверки.
Байты из этих замеров не прибавляются к клиентскому объёму.

Сначала сборщик публикует снимок счётчиков. При нехватке ресурсов
наблюдатели могут сохранить проверенную часть интервала. Для неё отдельная
метка, поэтому она не увеличивает число полных интервалов. Журнал
[`traffic-lab continuity`](../modules/traffic-observatory/docs/traffic-lab.md#sampling-continuity)
различает пропуск снимка и сбой классификатора. Новое UDP-соединение
проверяется по событию ядра, владельцу и конечному идентификатору.
Подтверждённые события nDPI учитываются отдельно от измеренных байтов.

Если после полного чтения счётчиков не удалась привязка имён, сборщик
отбрасывает все метки этого пакета и сохраняет измеренные байты.
При снижении запаса RAM первыми завершаются наблюдатели DNS и рукопожатий.
Журнал публикаций и покрытие суток измеренными интервалами проверяются
отдельно через `traffic-lab continuity --intervals`. Оператор сохраняет
[результаты пилотов](../modules/traffic-observatory/docs/traffic-lab.md#recording-and-comparing-pilots)
вне Git с указанием ревизии и времени замера. В журнале нет имён и адресов
устройств. Для возврата к штатному сбору достаточно остановить пилот.

[Traffic Intelligence](traffic-types.md#english) has two paths on the VPS.
Its [accounting library](../modules/traffic-intelligence/lib/accounting/)
prepares client, network and destination data through the existing SQLite
writer. A separate container checks paired v3 snapshots and publishes the
rolling aggregate for the desktop and mobile traffic pages. The container
has no network access or router keys. Console displays both results.

[Схема Traffic Intelligence](traffic-types.md#русский) показывает путь
от ограниченных окон RAM на роутере через сборщик и анализатор на VPS
к сводке в Console. Библиотека учёта готовит данные в существующей SQLite.
Отдельный процесс рассчитывает скользящую сводку по парным снимкам.
Гипотезы о типе не повышают долю подтверждённых имён.

The [release check](traffic-quality.md) validates byte arithmetic and live
data sufficiency before requiring 45% name coverage and 80% application
coverage within the named bytes. The
[client views](../modules/ghostroute-console/docs/client-traffic.md) group
measured traffic by stable client key and period. The RAM observer matches
counter deltas to a connection generation before aggregation. Its host signal
is independent of the DNS journal and never creates a DNS query. App-only
agreement between several domains cannot establish a unique domain.

Authenticated proxy connections are an independent view of a profile.
The accounting writer publishes `profile_activity` in the same SQLite
transaction as the inventory. Its partial index follows raw event retention.
Counter-only, connection-only and byte-attributed observations remain
distinct. [Client examples](../modules/ghostroute-console/docs/client-traffic.md#profiles-and-connections)
explain how to read a period longer than the retained event history.

Device intervals and sampled flows have distinct measurement boundaries.
The v3 reader compares deduplicated detail with its covering LAN intervals.
Console compares all measured destinations, including unnamed IPs, with
the selected device's inventory total. A scoped filter keeps only the
sample breakdown for comparison within that scope. Neither diagnostic
adds the two sources together or changes the release denominator.

The [two coverage stages](../modules/traffic-intelligence/README.md#traffic-coverage)
use the same measured flow population. Traffic Observatory links an answer
to a client and address. Traffic Intelligence classifies a supported name.
Provider estimates and unassigned bytes cannot fill a missing DNS answer.
The router retains the hot state in RAM. No historical migration is required.

Home Reality profile accounting is intentionally narrow: read-only
`mobile-reality-counters.tsv` deltas become `home_reality_samples`, and
`traffic_facts` represents them as `Home Reality ingress` with all bytes in
`unknown_bytes`, `route_status=unknown` and `dns_status=no_match`. The pipeline
does not recreate legacy per-destination estimates such as Apple/iCloud from
encrypted ingress counters unless real DNS/flow evidence exists.

The [LAN accounting owner](../modules/traffic-observatory/docs/traffic-observability.md#lan-accounting-maintenance)
counts original redirected uploads on INPUT and replies on OUTPUT.
The evidence readers never install those hooks.

LAN/Wi-Fi route accounting may additionally use read-only
`lan-device-counters.tsv` deltas. When destination flow samples are present but
per-destination egress proof is missing, `traffic_facts` can allocate that
client's bytes by the observed VPN/WAN/other counter split and mark the row
`route_status=counter_allocated`. This is route-split evidence for the
client/window, not exact per-destination byte proof.

Ingress route accounting uses the same allocation model. `sing-box` outbound
log evidence records the inbound tag (`reality-in`, Channel B relay SOCKS,
Channel C Shadowrocket HTTP, Channel C Naive) when it can correlate the same
connection id. When an ingress byte counter exists for that channel/profile,
`traffic_facts` may allocate the ingress bytes by the observed VPS/direct
outbound mix and mark detailed verification as `ingress_route_allocated`.

Console may store old or legacy traffic rows for history/debug, but operational
traffic windows must pass a read-model eligibility gate before they reach
Dashboard, Clients or Live. Eligible rows must be Traffic Observatory facts with
a non-negative byte split satisfying
`bytes = via_vps_bytes + direct_bytes + unknown_bytes`; legacy
`traffic-report`-derived allocation rows such as connection-share/domain-or-SNI
estimates are excluded from current GUI totals.
Prepared Dashboard, Clients and LLM-safe report windows are materialized per
coarse traffic class (`all`, `client`, `personal_cloud`,
`service_background`, `unclassified`). The GUI must select the prepared window
matching the active `trafficClass` filter so personal-cloud or service-heavy
devices remain visible in `All traffic` while strict `Client` views stay clean.

Facts and interpretation are intentionally separate:

- `traffic_facts` owns accounting facts: client, destination/IP, protocol,
  bytes, route intent, route verification, DNS link confidence and evidence
  status.
- `accounting_status` is limited to accounting correctness; route and DNS
  status are separate fields.
- `destination_enrichment` and `decision_candidates` are local Traffic
  Intelligence outputs. They can explain traffic and suggest review actions,
  but they must not rewrite bytes, route split, route verification, DNS
  confidence, managed domains, filters or routing policy.
- Traffic Intelligence exposes additional GUI axes (`traffic_lane`,
  `dns_category`, `decision_hint`) for Client, Service/system,
  Analytics/trackers, CDN/shared infra and Unknown/review workbench views. These
  axes are interpretation only and do not replace `traffic_class` or
  accounting.
- `client_traffic_by_lane` and `client_destination_by_lane` materialize those
  axes into a client-centric GUI/test layer. They are rebuildable views over the
  aggregate pyramid, not a duplicate ledger.
- `client_route_evidence_defects` materializes route proof gaps by client and
  destination, so high `Unknown` route accounting can be investigated separately
  from content/category unknowns.
- Optional IP/provider enrichment is local-first through `ip_prefix_catalog` and
  `ip_enrichment_cache`. External providers are advisory inputs only, disabled
  by default and never automatic blocking/routing authority.
- Unknown/weak destination classification is file-first: Console exports
  gitignored JSON/Markdown review queues for offline/LLM analysis, and stable
  results are promoted into deterministic local rules.

The VPS deployment keeps the Console app on `127.0.0.1:<console-local-port>`. Public operator
access normally uses a dedicated non-443 HTTPS listener with Basic Auth, nginx
and a small local buffering proxy. When client networks handle the non-standard
port poorly, host Caddy may also expose the same Console hostname on shared
`:443` and proxy it back to the local Console nginx listener; the layer4 wrapper
still intercepts only the configured Reality SNI before HTTP handling. The
shared-443 alias keeps static Console assets compressed upstream so mobile
browsers do not wait on a long identity CSS response before first paint. Large
operator views such as Traffic Explorer use paging and explicit detail/export
requests instead of rendering full evidence sets in one response.

## Channel A / Channel B / Channel C (текущая схема)

For the compact handoff version of A/B/C, see
[docs/channels.md](channels.md).

### Channel A

Для Channel A применяем home-first production-схему:

```text
Endpoint QR-клиент
  -> home public IP :<home-reality-port>
  -> ASUS sing-box Reality inbound
  -> managed split:
       STEALTH_DOMAINS / VPN_STATIC_NETS -> Reality outbound to active managed egress
       other destinations                 -> direct home WAN
  -> Интернет
```

Что видит сеть перед home endpoint:

```text
LAN clients: обычный домашний LAN/Wi-Fi трафик к роутеру
remote clients: endpoint -> home public IP/DDNS на home Reality port
```

Статус: основной production router data plane. Channel A владеет router
REDIRECT/DNS/catalog behavior и не должен зависеть от B/C.

### Channel B

Текущая home-first генерация URI включает `allowInsecure=1`. Это известная
граница аутентификации сервера, отдельная от работающего routing path. Проверка
сертификата на реальных клиентах и совместимый переход описаны в
[реестре RA-02](routing-assurance-roadmap.md#ra-02--аутентификация-сервера-channel-b).

В текущей схеме Channel B работает как отдельная production selected-client
home-first lane:

```text
Endpoint client
  -> VLESS + XHTTP + TLS to home ingress :<home-channel-b-port>
  -> router local Xray ingress `channel-b-home-in`
  -> local sing-box SOCKS (inbound `channel-b-relay-socks`)
  -> managed split по `stealth-domains` / `stealth-static`
       - managed    -> reality-out -> active managed egress
       - non-managed -> direct-out -> home WAN
  -> Интернет
```

Что видит мобильный оператор:

```text
endpoint -> home public IP/DDNS
TLS / HTTP-like XHTTP traffic
```

Статус: production selected-client lane. Он изолирован от Channel A ownership,
но использует тот же managed split и `reality-out` после локального relay.

Как это понимать в проде:

- A/B/C дают первичный hop в home-network для managed endpoint traffic.
- У A managed split делается прямо на home Reality inbound.
- У B managed split делается после локального relay в sing-box.
- У C1-sing-box managed split делается прямо после sing-box Naive inbound.
- У C1-Shadowrocket managed split делается после sing-box HTTP inbound; это Shadowrocket
  compatibility, а не Naive.
- Власть над инкапсуляцией и правилами изолирована: `20-stealth-router.yml` для A и
  `21-channel-b-router.yml` / `22-channel-c-router.yml` для B/C.

### Channel C

Channel C has two current shapes.

C1-Shadowrocket is the Shadowrocket compatibility lane proven live on 2026-04-28:

```text
Endpoint Shadowrocket client
  -> HTTPS CONNECT over TLS to home public IP :<channel-c-shadowrocket-public-port>
  -> WAN REDIRECT to router internal :<channel-c-shadowrocket-ingress-port>
  -> ASUS sing-box HTTP inbound `channel-c-shadowrocket-http-in`
  -> managed split по `stealth-domains` / `stealth-static`
       - managed     -> reality-out -> active managed egress
       - non-managed -> direct-out -> home WAN
  -> Интернет
```

C1-Shadowrocket is not Naive. It exists because Shadowrocket imported Naive-like QR
profiles but the router-side sing-box Naive inbound rejected the live attempts
with `not CONNECT request`. The compatibility path proved that Shadowrocket can
work through the home-first architecture when the router exposes authenticated
HTTPS CONNECT over TLS.

C1-sing-box is the intended native Naive lane:

```text
Endpoint SFI/sing-box client with outbound "type": "naive"
  -> Naive / HTTPS-H2-CONNECT-like to home public IP :<home-channel-c-public-port>
  -> optional WAN REDIRECT to router internal :<home-channel-c-ingress-port>
  -> ASUS sing-box Naive inbound `channel-c-naive-in`
  -> managed split по `stealth-domains` / `stealth-static`
       - managed     -> reality-out -> active managed egress
       - non-managed -> direct-out -> home WAN
  -> Интернет
```

C1-sing-box is server-ready on the router, but the tested iPhone SFI app used
sing-box `1.11.4` and failed with `unknown outbound type: naive`. Native SFI
profile generation is disabled by default until an iOS client with Naive
outbound support is selected.

C1-Shadowrocket is persisted by `22-channel-c-router.yml`, the router firewall
hook, client generation and verify checks.

C1 не имеет VPS-only Squid/stunnel/tinyproxy backend. Старый direct-to-VPS
Channel C дизайн удалён из активного кода.
C1 requires a Naive-capable sing-box build (`>= 1.13`) on the router; when C1 is
enabled the router config uses route `action: sniff` rules instead of legacy
inbound sniff fields so the same generated config can pass modern `sing-box
check`.

During a WAN incident where `wan0` reports `carrier=0`, the router has no
physical/provider link. That condition is below GhostRoute and does not change
the architectural status of Channel A.

### Cold fallback: manual WireGuard recovery only

WireGuard (`wgs1` + `wgc1`) is **not** active in steady state. The runtime
invariants in [`SECURITY.md`](../SECURITY.md) and `AGENTS.md` require
`wgs1_enable=0`, `wgc1_enable=0`, no `RC_VPN_ROUTE` and no `0x1000` outside the
fallback script. The preserved `wgc1_*` NVRAM exists for one purpose only:
manual recovery during a catastrophic Reality outage.

Activation rules:

- Manual only — there is **no automatic failover** from Channel A/B/C to
  WireGuard. Auto-promotion is intentionally not implemented (see
  [ADR-0004](adr/0004-deprecated-wireguard-cold-fallback.md) and
  [ADR-0006](adr/0006-channel-terminology-and-manual-fallbacks.md)).
- Single entry point:

  ```bash
  ssh admin@<router_lan_ip> '/jffs/scripts/emergency-enable-wgc1.sh --dry-run'
  ```

  Run with `--dry-run` first to inspect the planned changes; drop `--dry-run`
  only after confirming Channel A/B/C cannot recover via the documented
  runbooks. The script is the only sanctioned path that touches `wgc1_*`,
  `RC_VPN_ROUTE` or the legacy `0x1000` mark.
- Exit criterion: after Reality is restored, run `./verify.sh --verbose` and
  confirm the invariants above are green again before considering the incident
  closed.

Anything that automatically toggles `wgc1_*` NVRAM, reintroduces `VPN_DOMAINS`
or routes managed traffic through `wgc1` violates the architecture and must be
removed.

### Legacy

Legacy `wgs1`/`wgc1` are decommissioned in normal operation. `wgc1_*` NVRAM is
preserved only as the cold fallback documented above.

## Components

| Component | Role |
|---|---|
| ASUS RT-AX88U Pro + Merlin | dnsmasq/ipset/iptables, sing-box, dnscrypt-proxy |
| `dnsmasq` | fills `STEALTH_DOMAINS`, includes static/auto catalogs, filters AAAA while IPv6 is off, and sends managed foreign DNS to the dnscrypt-backed local forwarder |
| `dnscrypt-proxy` | upstream DNS on `127.0.0.1:<dnscrypt-port>`; its DoH traffic goes through sing-box SOCKS/Reality |
| `dnscrypt-watchdog.sh` | router cron guardrail for the dnscrypt listener; restarts only dnscrypt-proxy when `127.0.0.1:<dnscrypt-port>` disappears |
| `sing-box` on router | `redirect-in :<lan-redirect-port>`, home Reality inbound `:<home-reality-port>`, local SOCKS inbound for dnscrypt/Channel B relay, Channel C1 Naive inbound, C1-Shadowrocket HTTP inbound when enabled, `vps-dns-in` for DNS hijack compatibility, managed split, Reality outbound to active managed egress; its init script rejects zombie pids during post-reboot recovery |
| VPS host | Caddy :443, existing 3x-ui/Xray Docker container, optional restricted/private DNS resolver support |
| [Traffic Observatory](../modules/traffic-observatory/README.md) | Router sampling and the v3 fact contract |
| [Traffic Intelligence](../modules/traffic-intelligence/README.md) | Independent VPS reader and analyzer, plus the accounting library used by the collector |
| [Console](../modules/ghostroute-console/README.md) | Collection queue, SQLite persistence and desktop/mobile presentation |
| Channel A | active production `sing-box -> VLESS+Reality+Vision` path |
| Channel B | production selected-client home-first lane: router XHTTP ingress + local relay -> sing-box Reality upstream |
| Channel C | home-first selected-client lane: C1-Shadowrocket HTTPS CONNECT compatibility is live-proven; C1-sing-box Naive is server-ready but blocked by tested SFI `1.11.4` |
| Channel D | experimental Karing-only router-native NaiveProxy lab: pinned Caddy `forward_proxy@naive` on the home router serves a neutral cover site and relays into sing-box managed split |
| Channel anyT | production for eight issued imports: AnyTLS/TLS ingress, separate `sing-box-atls`, selected-client split and scoped automatic recovery |
| `VPN_STATIC_NETS` | historical ipset name for static CIDR routes used by Channel A |
| `wgc1` NVRAM | cold fallback only, disabled in steady state |

## Port And Listener Map

| Scope | Listener | Owner | Purpose |
|---|---|---|---|
| Router LAN | `:<lan-redirect-port>` | sing-box `redirect-in` | Transparent Wi-Fi/LAN managed TCP capture |
| Router WAN | `:<home-reality-port>` | sing-box `reality-in` | Channel A home Reality for remote clients |
| Router WAN | `:<home-channel-b-port>` | local Xray `channel-b-home-in` | Channel B selected-client XHTTP/TLS first hop |
| Router local | `127.0.0.1:<router-socks-port>` | sing-box `channel-b-relay-socks` | Channel B relay into shared managed split |
| Router WAN | `:<home-channel-c-public-port>` | DNAT/REDIRECT to C1 native | C1-sing-box public Naive endpoint, usually public `443` when enabled |
| Router internal | `:<home-channel-c-ingress-port>` | sing-box `channel-c-naive-in` | C1 native Naive inbound |
| Router WAN | `:<channel-c-shadowrocket-public-port>` | DNAT/REDIRECT to C1-SR | C1-Shadowrocket compatibility public endpoint |
| Router internal | `:<channel-c-shadowrocket-ingress-port>` | sing-box `channel-c-shadowrocket-http-in` | C1-SR HTTPS CONNECT inbound |
| Router WAN | `:<channel-d-public-port>` | DNAT/REDIRECT to Channel D Caddy | Experimental NaiveProxy-style public endpoint |
| Router internal | `:<channel-d-naiveproxy-ingress-port>` | Caddy `forward_proxy@naive` | Channel D first-hop termination |
| Router local | `127.0.0.1:<channel-d-socks-port>` | sing-box `channel-d-naiveproxy-socks-in` | Channel D relay into managed split |
| Router WAN | `:<anyt-port>` | separate `sing-box-atls`, scoped INPUT | Channel anyT verified TLS ingress for the preserved client identities |
| Router local | `127.0.0.1:<dnscrypt-port>` | dnscrypt-proxy | Primary managed DNS forwarder from dnsmasq |
| Router local | `127.0.0.1:<vps-dns-forward-port>` | sing-box `vps-dns-in` | DNS hijack compatibility listener, not the primary generated managed DNS target |
| VPS public | `:443` | system Caddy layer4 | Reality/Vision entrypoint |
| VPS local | `127.0.0.1:<xray-local-port>` | 3x-ui/Xray Docker publish | Reality backend behind Caddy |
| VPS restricted | `:<restricted-dns-port>` | Unbound, when enabled | Optional private resolver; never exposed as public DNS |
| VPS local | `127.0.0.1:<xui-admin-port>` | 3x-ui | Admin UI, localhost-only |

## Ansible Deployment Boundaries

Choose the smallest compatible release. The [module map](operational-modules.md)
identifies owners and tests. The [publication runbook](traffic-publication.md#installation-and-rollback)
covers version order, verification and rollback.

| Change / Изменение | Delivery boundary / Что обновлять |
|---|---|
| Five-minute reader · Сбор свежих наблюдений | [VPS service and timer](../modules/traffic-intelligence/vps/fresh-feed.yml). Verify a new matched pair and the original observation time. |
| Analyzer · Анализатор | [Isolated worker](../modules/traffic-intelligence/vps/deploy.yml). Confirm history compatibility and compare [CLI and Console](release-quality.md). |
| Accounting library · Библиотека расчётов | Rebuild the [Console collector](../modules/ghostroute-console/vps/deploy-readonly.yml) that consumes the library. Review other consumers if a shared contract changed. |
| Presentation · Интерфейс | [Console UI and mobile CSS](../modules/ghostroute-console/docs/operator-runbook.md#console-ui-release-and-git-rollback) from one revision. Verify both browser layouts. |
| Router policy · Маршрутизация | Use the channel owner below and [its verification rules](../ansible/README.md). Preserve unrelated channels and issued profiles. |

Выбирайте границы выпуска по месту исполнения кода. Если изменился формат
данных, проверьте совместимость всех читателей и порядок отката до обновления.
Для изменения каталога приложений требуется отдельное решение оператора.
Обычная публикация аналитики не требует установки нового сборщика на роутер.

| Playbook | Scope | Ownership boundary |
|---|---|---|
| `10-stealth-vps.yml` | VPS base | Shared Caddy listener, Channel A/Reality backend, UFW, VPS health. |
| `11-channel-b-vps.yml` | VPS Channel B | Optional direct-XHTTP backend + Caddy route validation for direct Channel B mode. |
| `20-stealth-router.yml` | Router | Channel A router data plane and router runtime hooks. |
| `21-channel-b-router.yml` | Router Channel B | Channel B home XHTTP ingress + local relay add-on, isolated from Channel A REDIRECT ownership. |
| `22-channel-c-router.yml` | Router Channel C | Channel C1 home Naive ingress add-on, isolated from Channel A REDIRECT ownership. |
| `31-channel-anytls-lab.yml` | Router Channel anyT | Status by default; isolated controller/policy and preserved identities. `enable` reinstalls/restarts only anyT; shared hook updates require the maintenance gate. |

`21` включает home-first вариант Channel B на роутере. `11` нужен только для
direct-XHTTP варианта Channel B.
`22` включает home-first Channel C1 на роутере.
Эти playbooks не должны мутировать Channel A/Reality state.

## Routing Matrix

| Source | Selector | Mechanism | Egress |
|---|---|---|---|
| LAN/Wi-Fi TCP (`br0`) | `STEALTH_DOMAINS`, `VPN_STATIC_NETS` | nat REDIRECT `:<lan-redirect-port>` | Channel A sing-box -> Reality |
| LAN/Wi-Fi UDP/443 (`br0`) | same sets | DROP | client fallback to TCP |
| LAN/Wi-Fi selected full-VPS set | reserved source IP set | TPROXY TCP/UDP to `channel-a-selected-lan-full-vps-in` | `reality-out` for internet-bound traffic |
| Endpoint QR/VLESS | generated Reality profile plus managed rule-sets | TCP/<home-reality-port> to home router | managed -> Reality; non-managed -> home WAN |
| Channel A Home Reality selected full-VPS set | Home Reality `auth_user` set | `reality-in` selected-user rule before managed split | `reality-out` for internet-bound traffic |
| Channel B selected-client profile | selected device only | TCP/<home-channel-b-port> to home router, then local relay into sing-box SOCKS with managed split | production home-first egress |
| Channel C1-sing-box selected-client profile | selected device only | TCP/<home-channel-c-public-port> to home router, then sing-box Naive inbound with managed split | stealth-primary home-first egress |
| Channel C1-Shadowrocket profile | selected device only | TCP/<channel-c-shadowrocket-public-port> to home router, then sing-box HTTP inbound with managed split | compatibility home-first egress |
| Channel anyT issued profile | one of eight preserved identities | AnyTLS/TLS to home router, separate selected-client policy projection | sensitive -> dedicated exit; managed -> current managed exit; ordinary -> home WAN |
| Router `OUTPUT` | none | no transparent capture | default WAN or explicit proxy |
| Emergency fallback | `STEALTH_DOMAINS`, `VPN_STATIC_NETS` | explicit `0x1000` mark from fallback script | `wgc1` |

## Domain Catalog

Single repo source:

```text
configs/dnsmasq-stealth.conf.add
```

Live include:

```text
/jffs/configs/dnsmasq.conf.add
  conf-file=/jffs/configs/dnsmasq-stealth.conf.add
```

Auto-discovery writes only:

```text
ipset=/example.com/STEALTH_DOMAINS
```

`VPN_DOMAINS` should be absent in the new steady state.

## Packet Flow

### LAN Client

```text
client DNS query
  -> dnsmasq
  -> matching IPv4 added to STEALTH_DOMAINS

client TCP connection
  -> PREROUTING -i br0
  -> match STEALTH_DOMAINS or VPN_STATIC_NETS
  -> REDIRECT :<lan-redirect-port>
  -> sing-box redirect inbound
  -> Reality outbound
  -> active managed egress exit
```

### Endpoint Home QR

```text
client app
  -> VLESS+Reality to home public IP :<home-reality-port>
  -> router Reality inbound validates router-side UUID/key/short_id
  -> if destination matches STEALTH_DOMAINS or VPN_STATIC_NETS:
       sing-box Reality outbound -> active managed egress exit
  -> otherwise:
       sing-box direct-out -> home WAN exit
```

The first network sees endpoint -> home endpoint traffic for Channel A/B managed
sessions. Websites still see the active managed egress exit for managed traffic; non-managed
destinations see the home WAN IP. See [modules/routing-core/docs/network-flow-and-observer-model.md](../modules/routing-core/docs/network-flow-and-observer-model.md)
for the full workflow and observer table.

### Router-Originated Traffic

Router `OUTPUT` is not transparently captured. Capturing router-originated
traffic globally can loop sing-box outbound connections. Diagnostics that need
Reality should use an explicit proxy or client profile.

### Channel B/C Device Clients

Channel B is production for selected device-client profiles and is documented
separately from normal Home Reality and emergency Reality profiles. Channel C is
C1 home-first with two explicit variants: C1-Shadowrocket compatibility is
live-proven, while C1-sing-box native Naive is server-ready and waits for an
iOS client with outbound `type: naive` support.

Current Channel B shape is home-first:

```text
client app
  -> VLESS+XHTTP+TLS to home public IP :<home-channel-b-port>
  -> router local Xray Channel B ingress
  -> router local relay -> sing-box SOCKS inbound
  -> managed split (same rule-sets as Channel A)
  -> sing-box Reality outbound -> active managed egress
  -> Internet
```

This keeps Channel B home-first while giving it a different first-hop
fingerprint from Channel A.

Current Channel C1-Shadowrocket shape is home-first compatibility:

```text
client app
  -> HTTPS CONNECT/TLS to home public IP :<channel-c-shadowrocket-public-port>
  -> router sing-box HTTP inbound channel-c-shadowrocket-http-in
  -> managed split (same rule-sets as Channel A)
  -> sing-box Reality outbound -> active managed egress
  -> Internet
```

Current Channel C1-sing-box target shape is native Naive:

```text
client app
  -> Naive/HTTPS-H2-CONNECT-like to home public IP :<home-channel-c-public-port>
  -> router sing-box Naive inbound
  -> managed split (same rule-sets as Channel A)
  -> sing-box Reality outbound -> active managed egress
  -> Internet
```

## Boot Hooks

| Hook | Responsibility |
|---|---|
| `firewall-start` | create `STEALTH_DOMAINS` as `hash:ip`, replay persisted `add STEALTH_DOMAINS ...` entries, load `VPN_STATIC_NETS`, enforce LAN-only SSH, call stealth-route-init |
| `stealth-route-init.sh` | apply REDIRECT, QUIC DROP and mobile Reality INPUT rules |
| `services-start` | single-owner boot hook; starts only `ghostroute-runtime-supervisor.sh boot` |
| `ghostroute-runtime-supervisor.sh` | dependency-ordered startup, watchdog cron registration, targeted listener recovery, Channel M on-demand control and delayed firewall stabilization |
| `cron-save-ipset` | atomically persist `STEALTH_DOMAINS.ipset`; keep the last valid snapshot on save failure |
| `cron-traffic-snapshot` | collect WAN/LAN/Tailscale/device counters |
| `rotate-singbox-log` | cap `/opt/var/log/sing-box.log` growth and retain short compressed archives |
| `nat-start` | intentionally no Channel A work |

`STEALTH_DOMAINS` is a dnsmasq-populated set of resolved IPv4 addresses, so it
must stay `hash:ip`. `VPN_STATIC_NETS` is the static CIDR set and remains
`hash:net`. Replaying only saved `add STEALTH_DOMAINS ...` lines avoids Merlin
`ipset restore` aborting on the saved `create` line after a reboot or firewall
rebuild.
The dynamic set has no entry timeout. A later catalog or DNS change therefore
does not automatically remove an old address; see the
[privacy assurance contract](privacy-assurance.md#what-the-lan-guard-covers)
before changing its lifecycle.

## Verification

```bash
ROUTER=<router_lan_ip> ./verify.sh
cd ansible && ansible-playbook playbooks/99-verify.yml --limit routers
```

Critical invariants:

- `wgs1_enable=0`
- `wgc1_enable=0`
- `VPN_DOMAINS` absent
- `STEALTH_DOMAINS` present
- `VPN_STATIC_NETS` present
- no `RC_VPN_ROUTE`
- no `0x1000` rule outside emergency fallback
- `filter-AAAA` present while IPv6 is disabled
- Channel B is not required for Channel A health, and Channel C is not required
  for production health until promoted; any channel enablement must keep Channel
  A REDIRECT/TUN/DNS ownership unchanged and remain explicit (`11` + `21` for B,
  `22` for C)
