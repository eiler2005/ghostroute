# GhostRoute

### Домашняя маршрутизация и анализ трафика на ASUS Merlin

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/eiler2005/ghostroute/actions/workflows/ci.yml/badge.svg)](https://github.com/eiler2005/ghostroute/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/Router-ASUS%20Asuswrt--Merlin-blue)](https://github.com/RMerl/asuswrt-merlin.ng)
![Routing](https://img.shields.io/badge/Routing-VLESS%2BReality-5B5FC7)
![Status](https://img.shields.io/badge/Status-Active-brightgreen)

**[English version](README.md)**

GhostRoute работает на роутере ASUS с Asuswrt-Merlin. Домашним устройствам
не нужны отдельные приложения. Обычный трафик идёт напрямую, выбранные
направления — через VPS. Удалённые клиенты могут подключаться через дом.
На VPS работает аналитика для веб-консоли на компьютере и телефоне.

[Быстрый старт](#быстрый-старт) · [Архитектура](docs/architecture.md#карта-системы) · [Модули](modules/README.md) · [Экраны Console](modules/ghostroute-console/README.md#console-preview) · [Справочник](docs/README.md)

![Устройства выходят в интернет напрямую или через VPS. Отдельно показан путь наблюдений от роутера через Traffic Intelligence в Console.](docs/assets/diagrams/ghostroute-overview-ru.png)

**Сплошные линии** показывают путь соединения. Выход выбирает
[Routing Core](modules/routing-core/README.md). **Пунктир** показывает путь данных
для отчётов. VPS забирает наблюдения с роутера, [Traffic Intelligence](modules/traffic-intelligence/README.md)
готовит результаты, [Console](modules/ghostroute-console/README.md) их отображает.
Компьютер оператора можно выключить.

| Задача | С чего начать |
|---|---|
| Разобраться, куда идёт соединение | [Каналы](docs/channels.md) → [Правила маршрутизации](docs/routing-policy-principles.md) |
| Понять цифры в Console | [Какие байты учитываются](docs/traffic-types.md#измерения-на-dashboard) → [Когда меняются итоги](docs/traffic-publication.md#ru) |
| Проверить пропуски в данных | [Качество релиза](docs/release-quality-ru.md) → [Расписание сборщика](modules/ghostroute-console/docs/operator-runbook.md#collection-cadence) |
| Изменить один компонент | [Модули и команды](docs/operational-modules.md) → [Тесты](docs/testing.md) → [Развёртывание](ansible/README.md) |

<details>
<summary>Версии ПО, совместимость и административный доступ</summary>

[Карта роутера](docs/router-runtime-map.md) показывает установленные службы,
файлы, проверки и схемы каналов. [Версии ПО и правила обновления](docs/runtime-inventory.md)
разделяют установленные версии, зависимости репозитория и цели обновлений.
Для входа с Mac через Tailscale и восстановления по LAN или через бастион
см. [инструкцию по SSH](docs/router-management-access.md). Порядок проверки
событий входа и ротации описан в [регламенте аудита VPS](https://github.com/eiler2005/praefectus-ai/blob/main/docs/runbooks/security-audit.md).
[Инвентаризация ПО VPS](configs/vps-software-versions.json) фиксирует версии
по ролям и явно отмечает ограничения совместимости.
[Матрица совместимости](docs/software-compatibility.md) описывает проверенные
сочетания версий, причины фиксации старого ядра и границы проверки Snell.
[Проверки приватности и восстановления](docs/privacy-assurance.md) разделяют
состояние роутера, активные пробы и подтверждение с реального клиента.
[Замена внешнего выхода](modules/routing-core/docs/managed-egress-profile-rotation.md)
поддерживает TCP или gRPC с Reality с сохранением пользовательских QR и профилей.
[Карта VPS](https://github.com/eiler2005/praefectus-ai/blob/main/docs/vps-runtime-map.md) описывает канал M, Console и сетевые службы.

[Английская версия](README.md) служит техническим справочником. Здесь основной
акцент на эксплуатации.
</details>

## Как устроен проект

- **Архитектура.** [Схема системы](docs/architecture.md#карта-системы) показывает
  путь соединения и путь статистики. [Справочник](docs/operational-modules.md)
  связывает модули с командами и тестами. [Журнал решений](docs/adr/) объясняет
  выбор архитектуры.
- **Тестирование.** [Автоматические проверки](.github/workflows/ci.yml)
  охватывают контракты данных, тестовые наборы и интерфейс.
  [Порог покрытия кода 80%](docs/testing.md#code-coverage) действует для Python и
  Node в сумме и отдельно для Traffic Intelligence и Console. Учёт трафика на Ruby,
  статистика каналов на Go и обработка DNS на C проходят независимые проверки.
  [Как запустить нужные тесты](docs/testing.md).
- **Безопасность.** Секреты хранятся вне Git. У оператора и Console разные
  ключи доступа к роутеру. Команды Console ограничены, исходные отчёты остаются
  приватными. [Правила безопасности](SECURITY.md).
- **Эксплуатация.** [Цели проекта](docs/prd.md) и [показатели надёжности](docs/operational-slos.md)
  помогают оценивать изменения. Для проверки и восстановления есть
  [отдельный модуль](modules/recovery-verification/README.md).

## Обслуживание и очистка

[Карта хранения](docs/architecture.md#где-лежат-данные-о-трафике) объясняет,
какие данные остаются в RAM, на USB и на VPS. [Правила очистки](docs/maintenance-and-retention.md)
описывают, что можно удалить и что сохранить для отката. Console хранит историю
трафика до 14 дней. Для месячного бюджета до 31 дня остаются суточные итоги
по клиентам без адресов назначения. Сырые данные удаляются раньше.
Для [качества релиза](docs/release-quality-ru.md) действуют свои сроки. Подробные
данные хранятся семь дней, суточные сводки позволяют сравнить 14, 30 и 90 дней.

[Постквантовая миграция](docs/post-quantum-migration.md) описывает проверку
REALITY, сертификатов и поэтапное обновление управленческой сети.

## Аварийный резерв выхода

[Контроллер холодного резерва](modules/routing-core/docs/emergency-egress.md)
проверяет `backup_reality` каждые пять минут. После 30 минут непрерывно наблюдаемых
общих отказов он останавливает основной профиль, проверяет
`backup_reality_emergency` и включает его при успехе. Два профиля одновременно не
используются. Возврат на основной — вручную; клиентские QR сохраняются. Локальные
неисправности и частичный отказ приложений не запускают переключение.
[Архитектурная схема](docs/architecture.md#аварийное-переключение-managed-выхода).

## Статус каналов

Дополнительный [Snell + ShadowTLS lab](modules/routing-core/docs/channel-snell-lab.md)
содержит три экспериментальные учётные записи. Супервизор запускает включённый
Snell после перезагрузки и проверяет его каждую минуту. Для проверки доступности
из внешней сети нужен реальный клиент.

Столбец failover ниже описывает переключение **между клиентскими каналами**.
Опциональный аварийный резерв меняет общий backend выхода, сохраняя выбранный канал.

| Канал | Статус | Первый hop | Scope | Автоматический failover |
|---|---|---|---|---|
| A | Production router data plane | Endpoint или LAN -> home router | LAN split routing, selected full-VPS sets, Home Reality clients, active managed Reality egress | Нет |
| B | Production для selected device-client профилей | Endpoint -> home router XHTTP/TLS ingress | Protocol-diverse home-first client lane через managed split | Нет |
| C | C1-Shadowrocket live compatibility + C1-sing-box native Naive design | Endpoint -> home router HTTPS CONNECT или Naive ingress | Home-first selected-client lane; C1-SR iPhone-proven, C1-sing-box server-ready, заблокирован SFI 1.11.4 | Нет |
| D | Experimental router-native NaiveProxy lab | Endpoint -> home router Caddy forward_proxy@naive на `:<channel-d-public-port>` | Karing/NaiveProxy-style proof lane через тот же managed split; выключен по умолчанию | Нет |
| anyT | Production для выданных клиентских профилей | Endpoint -> домашний AnyTLS/TLS | 8 закреплённых клиентских импортов, общий split, восстановление после загрузки и firewall rebuild | Нет |
| M | Региональная служебная политика | Выбранные приложения | Выход в заданном регионе, изолированный от клиентской маршрутизации | Нет |
| WireGuard | Cold fallback only | Manual emergency script | Catastrophic Reality outage recovery | Нет |

Отдельный [тестовый Amn](modules/routing-core/docs/channel-amn-research.md) проверяет
вход AmneziaWG по пути iPhone → домашний роутер → managed-политика → VPS или
домашний WAN. В штатном состоянии он отключён. Для Amn можно явно включить
восстановление после перезагрузки при актуальной проверенной проекции политики.
Для него подготовлены [8 отдельных QR-профилей Channel Amn 01–08](modules/client-profile-factory/docs/client-profiles.md#channel-amn-eight-named-clients);
первый сохраняет ключи уже проверенного подключения.
Архитектурные схемы: [на русском](docs/assets/diagrams/channel-amn-architecture.html)
и [на английском](docs/assets/diagrams/channel-amn-architecture-en.html).

---

Протокол и программа — разные части схемы: удалённый A использует VLESS +
Reality/Vision на sing-box, B — VLESS + XHTTP/TLS на Xray, рабочий C1-Shadowrocket —
HTTPS CONNECT/TLS на sing-box. Общий managed-выход с роутера на VPS использует
VLESS + Reality: TCP/Vision или gRPC без Vision, в зависимости от выхода. [Таблица протоколов и компонентов](docs/channels.md#protocols-and-implementations).

## Обзор

[Channel anyT](modules/routing-core/docs/channel-anytls-lab.md) — рабочий
дополнительный AnyTLS/TLS-вход с 8 утверждёнными production QR и восстановлением
после загрузки, сбоя процесса и firewall rebuild. Выданные импорты сохраняются
при обслуживании по [контракту совместимости](AGENTS.md#channel-anyt-protected-production-contract).
Отдельный процесс применяет общий sensitive / managed / direct split; смена
роутерного выхода не требует новых клиентских QR.
Общий deploy gate автоматически сверяет утверждённые профили и live settings,
проверяет HTTPS через anyT; повторный экспорт утверждённого набора блокируется.
[Схемы маршрутов и запуска](docs/assets/diagrams/ghostroute-platform-ru.html)
показывают владельцев процессов; порядок проверки и восстановления описан в runbook.

GhostRoute — layered routing setup для endpoint-клиентов, домашнего ASUS
Merlin роутера и удаленного VPS egress. Отдельная служебная политика
поддерживает приложения, которым нужен выход в заданной стране или регионе.
Домашние устройства могут оставаться без клиентских VPN-приложений, а managed
endpoint-клиенты могут применять собственную first-hop routing policy еще до
входа на домашний роутер. Базовый режим — managed-domain split, но выбранные
домашние Wi-Fi/LAN устройства и выбранные Channel A Home Reality профили могут
быть переведены в full-VPS mode: весь internet-bound трафик идет через
`reality-out`, а local/private остается локальным.

Sensitive sites mode направляет выбранные назначения через отдельный
`sensitive-out` перед общими managed-правилами. LAN guard защищает уже
классифицированные managed IPv4 TCP и UDP/443 при восстановлении REDIRECT;
атомарное сохранение ipset оставляет последний корректный снимок. Служебный
Channel M сохраняет отдельную региональную служебную политику.

![GhostRoute: домашние входы и три варианта выхода](docs/assets/diagrams/ghostroute-routing-ru.png)

[Редактируемые схемы маршрутов, запуска и восстановления](docs/assets/diagrams/ghostroute-platform-ru.html)
· [English diagrams](docs/assets/diagrams/ghostroute-platform-en.html).

Модель слоев разделяет основные traffic-задачи:

- Layer 0 — endpoint/client-side routing. Клиентское приложение или системный
  VPN-профиль может выбрать `DIRECT` или `MANAGED/PROXY` до входа в GhostRoute.
  Например, Shadowrocket на iPhone/iPad/MacBook может использовать domain, IP,
  GEOIP и rule-list policy; это routing layer, а не просто VPN toggle.
- Layer 1 — managed channels. Channel A, Channel B, Channel C и experimental
  Channel D работают home-first: первая сеть видит endpoint -> home endpoint,
  а не endpoint -> VPS. Channel C теперь разделен на C1-Shadowrocket HTTPS
  CONNECT compatibility и C1-sing-box native Naive target. Channel D —
  выключенный по умолчанию router-native Caddy `forward_proxy@naive` lab на
  `:<channel-d-public-port>`, который заводит трафик в
  `channel-d-naiveproxy-socks-in` и тот же managed split. Channel M поддерживает приложения с
  региональными требованиями к выходу через изолированную служебную политику.
- Layer 2 — home router. Он завершает home-based channels и применяет managed
  split через `STEALTH_DOMAINS` / `VPN_STATIC_NETS`, плюс optional Channel A
  selected full-VPS override для выбранных устройств/профилей. Channel M не
  использует общую split-политику и сохраняет отдельные региональные правила.
  Защитная цепочка блокирует прямой LAN-выход к уже классифицированным managed
  IPv4, если TCP REDIRECT отсутствует, и блокирует managed UDP/443 при
  обновлении правил.
  [Схема пути на роутере](docs/architecture.md#layer-2--home-router) показывает
  границы каналов; ограничения приведены в
  [правилах маршрутизации](docs/routing-policy-principles.md).
  Reboot recovery централизован в `ghostroute-runtime-supervisor.sh`:
  `services-start` делегирует ему boot, supervisor регистрирует watchdog crons,
  восстанавливает listeners и делает delayed firewall stabilization после
  Merlin chain rebuild.
- Layer 3 — VPS. Он служит удаленным egress для выбранного managed traffic.

Production endpoint policy в этом репозитории остается country-neutral:
local/private/captive и trusted domestic направления идут `DIRECT`; non-local,
foreign, unknown или selected направления идут `MANAGED/PROXY`; `FINAL`
указывает на `MANAGED/PROXY` в country-aware deployment profiles. Конкретные
country suffixes, GEOIP lists и service lists относятся к private deployment
profiles, а не к общей архитектуре.

Только Channel A входит в automatic router data plane. Channel B — production
lane для selected device-client profiles с отдельным ingress/relay и без
захвата Channel A REDIRECT. Channel C означает только C1 home-first на
роутере: C1-Shadowrocket compatibility live-proven и C1-sing-box native Naive
server-ready/client-blocked, а не VPS-only backend. Автоматический failover
через B/C не включается. Channel M поддерживает приложения с региональными
требованиями к выходу через изолированную служебную политику.

Публичный контракт региональной служебной политики описан в
[docs/channel-m-environment.md](docs/channel-m-environment.md).

Legacy WireGuard (`wgs1` + `wgc1`) выключен в нормальной эксплуатации.
`wgc1_*` NVRAM сохранён только как cold fallback.

Если роутер показывает WAN `carrier=0` или "сетевой кабель не подключен", это
физическая/провайдерская авария WAN-link. Это не признак поломки Channel A,
Caddy/VPS или Reality data plane.

## Постквантовый переход

На проверенных строгих путях TLS и REALITY обязателен гибридный обмен
ключами. Для выделенных SSH-путей управления и обратного туннеля M
также внедрены композитные подписи. Подписи публичных TLS-сертификатов
пока классические. Продление сертификата не требует нового QR само по
себе, если профиль сохраняет совместимые имя, транспорт и доверие.

Mac, ASUS и оба VPS используют Tailscale 1.106.4. На туннелях от Mac
до всех трёх пиров подтверждён гибридный обмен с ML-KEM-768.

[ADR и контракт профилей](docs/adr/0012-separate-post-quantum-transport-and-identity.md)
· [Текущая приёмка](docs/post-quantum-status.md)
· [Проверка Tailscale](docs/tailscale-mac-pq-upgrade.md)
· [Схема](docs/assets/diagrams/ghostroute-platform-ru.html#pq)

## Операторский доступ к роутеру

- **Обычный вход с Mac.** Включите Tailscale и выберите в конфигурации SSH на Mac приватный профиль роутера. Роутер допускает SSH с закреплённого за этим Mac приватного IPv4-адреса. Mac проверяет ключ сервера Dropbear и входит по ключу оператора.
- **Локальный резерв.** Дома профиль LAN подключается к SSH прошивки по кабелю или Wi-Fi. Он работает и при отказе Tailscale или Entware.
- **Удалённый резерв.** `ssh ghostroute-router` подключается через `hermes_vps`. Независимый вход `ssh ghostroute-router-backup` использует выделенный публичный порт на `primary_vps` и работает без Tailscale. Оба бастиона разрешают пересылку только к SSH роутера. На WAN роутер принимает SSH только от разрешённых фиксированных источников. Проверьте резерв из той внешней сети, где он понадобится.

![Пути SSH к роутеру, ключ чтения отчётов Console и приватный архив журналов](docs/assets/diagrams/ghostroute-management-ru.png)

У Console отдельный ключ, которому роутер разрешает только читать отчёты. Системные события Merlin отправляет через Tailscale в приватный архив на VPS. [Вход, проверка журналов и восстановление](docs/router-management-access.md) · [Ограничения ключа Console](docs/console-router-ssh-access.md)

Для `deploy.sh`, `./verify.sh` и сбора отчётов действует `ROUTER_ACCESS_MODE=auto`. При маршруте через физический интерфейс домашней сети скрипты выбирают прямой SSH. В остальных случаях они проверяют удалённый адрес из `secrets/router.env` с параметрами бастиона из `secrets/router-management.env`. Если SSH-проверка не прошла, скрипты пробуют LAN. Для ручного входа по Tailscale указывайте его SSH-профиль явно.

---

## GhostRoute Console

[Качество релиза](docs/release-quality-ru.md) описывает независимые проверки
трафика и предупреждения в Console и CLI. См. [план выпуска](docs/traffic-intelligence-production-plan-ru.md).

![Как сборщик, SQLite и серверная выборка передают данные консоли](docs/assets/diagrams/ghostroute-console-ru.png)

[На компьютере и телефоне](modules/ghostroute-console/README.md#console-preview)
видны одни и те же популярные назначения за день. Счётчики устройств показывают
объём трафика. Если у соединения нет достоверной привязки к домену или приложению,
его байты могут остаться без категории. Доли приложений считаются от объёма
измеренных потоков, включая потоки без имени. [Подробнее о расчёте](modules/ghostroute-console/docs/data-pyramid.md#accounting-and-attribution-boundaries).

[Свежие наблюдения](docs/traffic-publication.md#ru) поступают независимо от
пересчёта истории. По умолчанию время успешного полного сбора входит в интервал
15 минут. Между запусками остаётся минимум три минуты. Если сумма не меняется,
[проверьте время расчёта](modules/ghostroute-console/docs/operator-runbook.md#when-dashboard-totals-change).
До 01:00 МСК почасовой график показывает одну точку. Её значение может
расти при каждом пересчёте.

Если Console зависает из дома, [проверьте публичный адрес с VPS](modules/ghostroute-console/docs/operator-runbook.md#browser-loading-diagnostics)
и отдельно само приложение на сервере. Если обе проверки прошли, прекратите
повторы из дома. Фильтрация у провайдера возможна, но один тайм-аут её
не доказывает.

## Возможности

- Domain-based routing через `dnsmasq` + `ipset`.
- Единый активный каталог для домашней LAN (`STEALTH_DOMAINS`).
- Общий static CIDR каталог для direct-IP сервисов через `VPN_STATIC_NETS`.
- Optional Layer 0 endpoint/client-side routing для устройств с rule-based
  client profiles, например Shadowrocket-style configs.
- Channel A managed egress за стабильным тегом `reality-out` с тремя
  operator-selectable mnemonic backend-ами: `primary_vps`, `backup_reality` и
  `hermes_vps`. Route contract не меняется — меняется только backend за ролью.
  Public docs не должны раскрывать real provider, endpoint, ASN, host family или
  mapping роли к инфраструктуре.
- Optional Channel A selected full-VPS set: выбранные домашние Wi-Fi/LAN
  устройства или Home Reality профили могут целиком выходить через VPS, пока
  остальные устройства сохраняют managed-domain split. Это Channel A override,
  а не failover через B/C.
- Channel B selected-client production home-first lane: выбранные устройства сначала
  подключаются к домашнему ingress через XHTTP/TLS, затем роутер relays трафик
  в локальный sing-box SOCKS и переиспользует выбранный Reality upstream на VPS
  `:443`.
- Channel C C1 lane: C1-Shadowrocket использует HTTPS CONNECT/TLS как
  live-proven iPhone compatibility path; C1-sing-box использует router-side
  native Naive, но пока ожидает iOS client support for outbound `type: naive`.
  Оба варианта применяют тот же managed split и выбранный Reality upstream.
- Channel D Karing-only NaiveProxy lane: выбранные клиенты Karing подключаются
  к домашнему TCP/<channel-d-public-port>, router-native Caddy `forward_proxy@naive` relays трафик
  в `channel-d-naiveproxy-socks-in`, а sing-box применяет тот же managed split.
  Server-side build pinned на `klzgrad/forwardproxy`, но live fingerprint
  остается Karing-like; cover site отвечает на обычный unauthenticated HTTPS
  GET. Channel D выключен по умолчанию и не является Channel C proof.
- Channel M поддерживает приложения с региональными требованиями к выходу
  через изолированную служебную политику.
- Router-side VLESS+Reality ingress на TCP/<home-reality-port> для удаленных
  клиентов: первая сеть видит home endpoint, а не VPS endpoint.
- Стабильный router-side `sing-box` TCP REDIRECT вместо нестабильного Merlin TUN routing.
- Auto-discovery доменов, который пишет только `STEALTH_DOMAINS`.
- Локальная генерация QR/VLESS-профилей из Ansible Vault.
- Health, traffic и catalog reports для человека и LLM handoff.
- Локальный модуль мониторинга работоспособности с `STATUS_OK` /
  `STATUS_FAIL`, `summary-latest.md` и внутренними alert-журналами на диске
  роутера.

### Переключение managed egress backend

Один локальный оператор-хелпер выбирает, какой backend обслуживает общий
`reality-out` для Channel A/B/C. Он правит только Vault-селектор, сохраняет
зашифрованный backup и опционально redeploy роутера:

```bash
./modules/routing-core/bin/managed-egress-mode status
./modules/routing-core/bin/managed-egress-mode set hermes_vps --deploy-router
./modules/ghostroute-health-monitor/bin/managed-egress-check
./modules/ghostroute-health-monitor/bin/egress-backend-health
```

Доступные режимы: `primary_vps`, `backup_reality`, `hermes_vps`. Переключение
меняет только upstream managed egress — не трогает client QR/VLESS artifacts,
ingress-порты и managed-каталоги. Channel D по умолчанию следует за этим общим
backend, но может быть запинен на собственный backend за `reality-out-d` через
`set <mode> --channel d` (canary-линия); Channel M не затрагивается. Полная
процедура — в
[docs/managed-egress-failover-roadmap.md](docs/managed-egress-failover-roadmap.md).
Backend с пометкой `quarantined:` исключён из `set` и отдельно показан в
`status`. Карантин снимается после проверки проблемной операции в приложении:
успешный TCP или web-запрос не доказывает загрузку фото и видео.
После снятия карантина повторите application canaries и проблемную загрузку
на клиенте. Доступность backend не гарантирована навсегда: сохраняйте проверенную
роль для отката. Активный Amn lab после смены production-политики нужно явно
обновить: он использует отдельную копию правил.
В публичных docs и commit text managed egress называется только mnemonic-ролью;
real provider/ASN/endpoint/host family/account mapping остаются в Vault или
gitignored operator notes.

**Режим чувствительных сайтов** отдельно направляет Claude/Anthropic,
OpenAI/ChatGPT и выбранные Google AI-сервисы через `sensitive-out`: по умолчанию
`hermes_vps`, либо явно согласованный и проверенный `backup_reality` для восстановления.
Остальные managed-направления сохраняют текущий backend. Режим включается
`vault_router_sensitive_sites_enabled`, использует отдельный каталог доменов и
не меняет client imports. Для совпавшего sensitive-трафика нет автоматического
fallback на другой IP. [Контракт, ограничения и проверки](modules/routing-core/docs/sensitive-sites-mode.md).
Экспериментальный `vault_router_sensitive_telegram_enabled` добавляет в тот же
режим домены Telegram и его reviewed IPv4-сети для native-приложений. Нужен
включённый основной sensitive mode; остальные managed-сервисы и Channel M
сохраняют свои маршруты. Срок наблюдения, проверки и ручной откат описаны
в [runbook режима](modules/routing-core/docs/sensitive-sites-mode.md).
Перед признанием постоянной политикой требуется наблюдение на реальных клиентах.

### Память роутера: основной и временный режим

Dropbear работает из прошивки, а постоянные правила доступа хранятся в JFFS.
Для приватного пути SSH нужен также Tailscale из Entware. Перед извлечением
накопителя проверьте вход по LAN. [Доступ к роутеру](docs/router-management-access.md) ·
[Перенос Entware](modules/recovery-verification/docs/usb-replacement.md)

В **основном режиме** программы Entware и `/opt/etc` лежат на writable USB/ext4;
внутренняя JFFS хранит hooks, конфиги dnsmasq и ключи, а RAM — работающие процессы
и сетевые правила. **Временный режим восстановления** при read-only USB читает
программы с флешки, но переносит `/opt/etc`, логи, PID, кэш dnscrypt и временные
файлы в RAM. После reboot конфиги и кэш восстанавливаются из приватного архива
в JFFS, а каталоги логов, PID и временных файлов создаются пустыми. Этот режим
зависит от читаемости USB и не заменяет исправный накопитель. Чувствительный режим
маршрутизации работает при обеих схемах хранения.
[Что и где хранится](docs/router-runtime-map.md#storage-ownership-and-operating-modes)
и [инструкция временного режима](modules/recovery-verification/docs/readonly-entware-boot-recovery.md).

**Как сокращается запись на USB.** Экспериментальный сборщик объединяет
показания каналов в одну транзакцию на пакет и пропускает повторную
выгрузку одинакового JSONL. История остаётся в SQLite на накопителе.
Отдельный часовой замер хранит поминутные данные в RAM.
[Схема, защита от сбоев и проверка результата](modules/traffic-observatory/docs/usb-polling-ru.md).

**Аварийный режим DNS до замены USB.** В оперативную память временно
перенесён только журнал DNS. Накопитель доступен лишь для чтения, поэтому
сохранённые итоги трафика могут отставать. До плановой замены оставьте
роутер включённым и не извлекайте USB. При перезагрузке временное
монтирование исчезнет. [Проверки и возврат в штатный режим](modules/recovery-verification/docs/usb-replacement.md#emergency-dns-mode-until-usb-replacement).

В обоих режимах раз в пять минут роутер запускает [сбор данных о LAN, DNS и маршрутах](modules/traffic-observatory/README.md).
Результаты хранятся в ограниченных буферах оперативной памяти. VPS читает их
для [свежих наблюдений и пересчёта истории](docs/traffic-publication.md#ru).
При перезагрузке теряются ещё не переданные подробности соединений.
Объём трафика измеряют отдельные счётчики устройств. Каждая служба
по-прежнему ведёт собственные журналы.
При ошибках EXT4 запланируйте [проверку отключённого накопителя](modules/recovery-verification/docs/usb-replacement.md#active-filesystem-errors).
Даже если новые ошибки перестали появляться, целостность раздела нужно проверить.

[Traffic Intelligence](docs/traffic-types.md#измерения-на-dashboard) готовит
на VPS сводки по WAN, клиентам и потокам. Console показывает эти измерения
отдельно. На страницах трафика видны доля подтверждённых имён,
типы трафика, гипотезы и неизвестный остаток по всей LAN. Для работы
системы ноутбук можно выключить.

[Проверка качества трафика](docs/traffic-quality.md) отдельно проверяет суммы
байтов, долю трафика с известным доменом и долю распознанных приложений среди
байтов с доменом. Минимум для доменов составляет 45%, цель 60%. Среди байтов с доменом нужно определить приложение хотя бы для 80%. Домен можно подтвердить по DNS
или по метаданным конкретного соединения. Покрытие только по DNS и доля
распознанных приложений во всём объёме выводятся отдельно. В разделе
[Clients](modules/ghostroute-console/docs/client-traffic.md) можно выбрать
клиента и посмотреть его приложения, домены и объёмы за период.
Расхождение даже на один байт при сверке счётчиков останавливает выпуск.
После [локальных тестов](tests/README.md#traffic-layer-gates) команда
`./tests/run-traffic.sh --quality` проверяет девять последних опросов роутера.

---

## Операционные модули

У каждого модуля есть описание кода и проверок. Если известен только симптом,
начните со [справочника модулей](modules/README.md).

- **GhostRoute Guard для Mac** — приложение и расширение Chrome.
  Для выбранных доменов Guard проверяет доступность прокси. Остальные
  сайты открываются через обычную сеть Mac. Доступны отдельный защищённый
  профиль, журнал в памяти и диагностика одной вкладки.
  См. [модуль и установку](modules/mac-privacy-guard/README.md).
  [Руководство пользователя](modules/mac-privacy-guard/docs/user-guide.md) ·
  [Тесты и приёмка](modules/mac-privacy-guard/tests/README.md).
  [Визуальное руководство: маршруты Chrome, компоненты и состояния](docs/assets/diagrams/ghostroute-guard-ru.html).
- **[Routing Core](modules/routing-core/README.md)** — классификация через dnsmasq и ipset, перенаправление
  соединений в sing-box, домашний вход Reality и выбор между прямым выходом
  и VPS. Для отдельных клиентов есть режим полного выхода через VPS.
- **[GhostRoute Health Monitor](modules/ghostroute-health-monitor/README.md)** — проверка доступности роутера и VPS,
  локальные отчёты, предупреждения и оценка риска изменений перед выпуском.
- **[Traffic Observatory](modules/traffic-observatory/README.md)** — счётчики WAN и клиентов, данные о соединениях,
  DNS и маршрутах. Отчёты по умолчанию скрывают имена устройств.
- **Traffic Intelligence** — [аналитика на VPS](modules/traffic-intelligence/README.md)
  рассчитывает объёмы по клиентам, определяет домены и приложения, проверяет
  [полноту и качество данных](docs/release-quality-ru.md). Каждое изменение
  каталога приложений требует отдельного решения оператора.
- **GhostRoute Console** — [сборщик и интерфейс](modules/ghostroute-console/README.md)
  ведут очередь импорта, сохраняют историю в SQLite и показывают готовые
  данные на компьютере и телефоне. [Архитектура Console](docs/ghostroute-console-architecture.md).
- **Принципы маршрутизации** — [политика клиента, выбор входа и выхода](docs/routing-policy-principles.md).
- **Политика DNS** — [как проверить путь DNS-запроса](docs/dns-policy.md).
  География резолвера служит вспомогательным признаком.
- **[DNS & Catalog Intelligence](modules/dns-catalog-intelligence/README.md)** — наблюдение за DNS, поиск доменов
  и проверка каталога маршрутизации. Ручные и автоматически обнаруженные
  записи хранятся отдельно.
- **[Performance Diagnostics Toolkit](modules/performance-diagnostics/README.md)** — диагностика задержек, повторных
  передач и проблем с пропускной способностью.
- **[SNI Rotation Guide for Reality](modules/reality-sni-rotation/README.md)** — проверка совместимости, смена SNI
  и порядок возврата к предыдущим настройкам.
- **[Client Profile Factory](modules/client-profile-factory/README.md)** — локальная подготовка профилей и QR из Ansible
  Vault. Приватные файлы остаются вне Git.
- **[Secrets Management](modules/secrets-management/README.md)** — шаблоны Vault и проверка репозитория на случайную
  публикацию ключей и других секретов.
- **[Recovery & Verification Toolkit](modules/recovery-verification/README.md)** — проверка состояния через `verify.sh`
  и Ansible, инструкции по восстановлению и ручному переходу на резерв.
- **Shared** — [общие функции](modules/shared/README.md) для нескольких модулей.

[Команды, границы ответственности и проверки](docs/operational-modules.md)
· [Состояние каналов](docs/channels.md).

---

## Архитектура в одном срезе

[Карта системы](docs/architecture.md#карта-системы) связывает маршрутизацию,
аналитику и развёртывание. Ниже подробнее показано, как выбирается выход.

![Домашние входы и три варианта выхода](docs/assets/diagrams/ghostroute-routing-ru.png)

[Редактируемые схемы маршрутов, запуска и восстановления](docs/assets/diagrams/ghostroute-platform-ru.html)
· [English](docs/assets/diagrams/ghostroute-platform-en.html).

```text
                         Control machine
                deploy.sh / Ansible / reports / vault
                              |
                              v
Layer 0 endpoint/client routing
  local/private/captive/trusted domestic -> DIRECT
  foreign/non-local/unknown/selected     -> MANAGED/PROXY
  FINAL                                  -> MANAGED/PROXY
                  |
                  v
Layer 1 managed channels
  Channel A -> endpoint -> home endpoint :<home-reality-port>
            -> ASUS sing-box Reality inbound
  Channel B -> endpoint -> VLESS+XHTTP+TLS -> home endpoint :<home-channel-b-port>
            -> router local Xray XHTTP/TLS ingress
  Channel C -> endpoint -> Naive/HTTPS-H2-CONNECT-like
            -> home endpoint :<home-channel-c-public-port>
            -> router sing-box Naive ingress
  Channel D -> Karing/Naive -> home endpoint :<channel-d-public-port>
            -> router Caddy forward_proxy@naive
            -> sing-box channel-d-naiveproxy-socks-in
  Channel anyT -> AnyTLS/TLS -> home endpoint :<anyt-port>
               -> отдельный sing-box-atls -> sensitive / managed / direct
  Channel M -> isolated service policy -> approved regional egress
Layer 2 home router
  services-start -> ghostroute-runtime-supervisor.sh boot
       prepare runtime -> sing-box -> firewall/stealth rules
       -> dnscrypt -> Channel B/D/M -> delayed firewall stabilization
       -> включённый anyT: свой reconcile / firewall hook / минутный cron

  Home Wi-Fi/LAN DNS -> dnsmasq + ipset
                              |
                              +-- managed DNS lookup
                              |     dnsmasq server=/managed/127.0.0.1#<dnscrypt-port>
                              |     -> dnscrypt-proxy -> sing-box SOCKS
                              |     -> reality-out -> dnscrypt upstream
                              |
                              +-- selected full-VPS override
                              |     reserved source IP / Home Reality auth_user
                              |     -> TPROXY или reality-in rule
                              |     -> reality-out -> active managed egress -> Internet
                              |
                              +-- managed match
                              |     STEALTH_DOMAINS / VPN_STATIC_NETS
                              |     -> sing-box REDIRECT / reality-in
                              |     -> VLESS+Reality outbound
                              |     -> active managed egress -> Internet
                              |
                              +-- non-managed match
                                    -> direct-out -> home WAN -> Internet

  Channel M -> isolated service policy -> approved regional egress

Layer 3 VPS
  remote egress for managed traffic and selected full-VPS traffic
  sites see VPS IP for managed and selected full-VPS traffic

Operational layer:
  Routing Core        -> dnsmasq/ipset/sing-box/Reality split
  Runtime Supervisor  -> reboot recovery, watchdog crons, firewall stabilization
  Health Monitor      -> STATUS_OK/FAIL, summaries, local alerts
  Traffic Observatory  -> счётчики, наблюдения и traffic-facts v3
  Traffic Intelligence -> итоги на VPS, распознавание и качество релиза
  GhostRoute Console   -> очередь сбора, история SQLite и интерфейс
  DNS Intelligence    -> lookup evidence, domain discovery, catalog review
  Performance Toolkit -> RTT/retransmit/TCP/MSS diagnostics
  SNI Rotation Guide  -> Reality cover validation, rotation, rollback
  Client Profiles     -> QR/VLESS, selected-client B/C/D artifacts from Vault
  anyT Profiles       -> 8 сохранённых приватных импортов; экспорт в Routing Core
  Secrets Management  -> vault, generated artifacts, secret-scan
  Recovery Toolkit    -> verify.sh, Ansible verify, runbooks, cold fallback
```

---

## Как это работает

### 1. Домашние Wi-Fi / LAN устройства

```text
Home Wi-Fi / LAN devices
      |
      +-- DNS query
      |     |
      |     v
      |  dnsmasq
      |  +-- managed domain -> STEALTH_DOMAINS
      |  +-- static network -> VPN_STATIC_NETS
      |  +-- other domain   -> normal DNS path
      |
      +-- TCP connection to matched IP
            |
            v
      ASUS Router / Merlin
      +-- nat REDIRECT :<lan-redirect-port>
      +-- sing-box redirect inbound
      +-- VLESS+Reality TCP/443
            |
            v
      VPS host
      +-- shared Caddy :443
      +-- Xray Reality inbound
            |
            v
      Internet
```

Домашним устройствам не нужны VPN-приложения. Роутер видит DNS-ответы, наполняет `STEALTH_DOMAINS`, перехватывает совпавший TCP-трафик в sing-box и отправляет его через Reality. UDP/443 для managed-направлений отклоняется, чтобы приложения fallback'ились с QUIC на TCP.

Выбранные домашние Wi-Fi/LAN устройства могут работать в Channel A selected
full-VPS mode: reserved source IP попадает в TPROXY, затем в
`channel-a-selected-lan-full-vps-in -> reality-out`. Local/private traffic
остается локальным. Plain DNS `:53` от таких selected устройств тоже
перехватывается и destination-overridden на strict resolver перед выходом через
`reality-out`, а остальные домашние устройства сохраняют managed-domain split.

### 2. Endpoint / client-side routing

```text
Endpoint device
  -> optional client-side rules
       local/private/captive/trusted domestic -> DIRECT
       foreign/non-local/unknown/selected     -> MANAGED/PROXY
       FINAL                                  -> MANAGED/PROXY
  -> selected managed channel
```

Layer 0 может существовать на любом endpoint, где клиент поддерживает
rule-based routing. Shadowrocket на iPhone/iPad/MacBook — основной пример
сегодня: config file может выбирать `DIRECT` или `PROXY/MANAGED` по domain,
IP, GEOIP или rule list до того, как traffic попадет в Channel A/B/C.
Устройства без Layer 0 policy по-прежнему могут полагаться на router-managed
split на Layer 2.

### 3. Remote QR / VLESS-клиенты

```text
Endpoint outside home
      |
      v
Client app imports generated QR profile
      |
      v
Home public IP :<home-reality-port>
      |
      v
ASUS Router / Merlin
+-- sing-box home Reality inbound
+-- managed destination
|     +-- STEALTH_DOMAINS / VPN_STATIC_NETS
|     +-- sing-box Reality outbound
|     +-- active managed egress
|     +-- Internet
+-- selected full-VPS Home Reality profile
|     +-- auth_user rule before managed split
|     +-- private/local direct
|     +-- other internet destinations -> active managed egress
+-- non-managed destination
      +-- sing-box direct outbound
      +-- home WAN
      +-- Internet
```

Для Channel A/B managed traffic первая сеть видит подключение endpoint к home
endpoint, а не напрямую к active managed egress. Home ISP видит tunnel home
router -> active managed egress. Managed-сайты/checker видят active managed
exit. Non-managed сайты видят home WAN IP, кроме явно выбранных Channel A
full-VPS профилей.

Подробная схема с полным workflow, портами, компонентами и таблицей "кто что
видит": [modules/routing-core/docs/network-flow-and-observer-model.md](modules/routing-core/docs/network-flow-and-observer-model.md).

### 4. Cold fallback

WireGuard не активен в steady state. Сохранённый `wgc1_*` NVRAM используется только через `modules/recovery-verification/router/emergency-enable-wgc1.sh` при катастрофическом отказе Reality.

### 5. Channel B/C/D device profiles

Channel B, Channel C и Channel D — device-client линии с разным уровнем зрелости.
Channel B работает как production lane для selected clients: выбранные устройства
подключаются к отдельному домашнему XHTTP/TLS ingress на роутере. Локальный
Xray завершает первый hop и передает трафик в локальный sing-box SOCKS, где
managed домены продолжают идти через существующий выбранный Reality upstream на VPS,
а non-managed — сразу в home WAN.
Channel C теперь разделен на два C1-варианта. C1-Shadowrocket подключается к
домашнему HTTPS CONNECT/TLS ingress на `:<channel-c-shadowrocket-public-port>` и попадает в
`channel-c-shadowrocket-http-in`; это compatibility, не native Naive.
C1-sing-box подключается к домашнему Naive ingress и попадает в
`channel-c-naive-in`; серверная часть готова, но протестированный iPhone SFI
`1.11.4` не поддержал outbound `type: naive`. Оба варианта используют общий
managed split.
Channel D — отдельный experimental router-native NaiveProxy lab: Karing или
NaiveProxy-style клиент подключается к домашнему `:<channel-d-public-port>`, Caddy
`forward_proxy@naive` на роутере принимает первый hop и передает трафик в
локальный sing-box SOCKS `channel-d-naiveproxy-socks-in`. Managed destinations
идут через `reality-out`, non-managed — через `direct-out`. Это не доказательство
Channel C native Naive и не замена C1.

Границы изоляции Channel B жесткие: отдельный ingress-port и локальный relay на
роутере без захвата Channel A REDIRECT, router DNS, TUN state и automatic
failover. Artifacts в
`ansible/out/clients-channel-b/`
считаются selected-client production credentials. Artifacts в
`ansible/out/clients-channel-c/` считаются explicit C1 selected-client
artifacts: C1-Shadowrocket live-proven, C1-sing-box native target.
`ansible/out/clients-channel-d/` считаются experimental Channel D credentials.

### 6. Channel M — региональная служебная политика

Channel M поддерживает приложения с региональными требованиями к выходу через
изолированную служебную политику.

## Технический стек

```text
Router:
  ASUS RT-AX88U Pro + Asuswrt-Merlin
  dnsmasq + ipset + iptables
  sing-box REDIRECT inbound on :<lan-redirect-port>
  optional Channel A selected full-VPS TPROXY inbound on :<full-vps-tproxy-port>
  sing-box home Reality inbound on :<home-reality-port>
  optional Channel B home XHTTP/TLS ingress on :<home-channel-b-port>
  optional Channel B local Xray relay к sing-box SOCKS на 127.0.0.1:<router-socks-port>
  optional Channel C1 Naive ingress on :<home-channel-c-ingress-port>
  optional Channel M service policy (operator-owned)
  policy DNS split via dnsmasq + dnscrypt-proxy через sing-box SOCKS/Reality
  dnscrypt listener watchdog on /jffs/scripts/dnscrypt-watchdog.sh
  sing-box vps-dns-in остаётся для DNS hijack compatibility
  Legacy WireGuard disabled; wgc1 NVRAM preserved for cold fallback

VPS:
  VPS Ubuntu host
  shared system Caddy with layer4 plugin on :443
  existing 3x-ui/Xray Docker container behind Caddy
  Xray/3x-ui Reality inbound on 127.0.0.1:<xray-local-port>
  optional restricted/private DNS resolver support:
    - 127.0.0.1 for host checks
    - Docker bridge / configured private target when enabled
    - host firewall allows restricted DNS only from trusted private sources
  public TCP/443 должен быть разрешён в provider и host firewall для Reality/Caddy
  public TCP/UDP 53 должен оставаться закрытым
  optional direct-mode Channel B Xray XHTTP on 127.0.0.1:<xhttp-local-port>
  stealth stack under /opt/stealth

Control:
  deploy.sh for router base runtime files/catalogs
  Ansible for VPS, router stealth layer, verification and QR generation
  ansible-vault for real credentials and client parameters
```

---

## Структура проекта

```text
configs/
  dnsmasq-stealth.conf.add        # STEALTH_DOMAINS for home LAN Channel A
  static-networks.txt             # shared CIDR catalog

ansible/
  README.md                       # Ansible control plane overview
  playbooks/10-stealth-vps.yml
  playbooks/11-channel-b-vps.yml
  playbooks/20-stealth-router.yml
  playbooks/21-channel-b-router.yml
  playbooks/22-channel-c-router.yml
  playbooks/30-generate-client-profiles.yml
  playbooks/99-verify.yml
  secrets/stealth.yml             # ansible-vault, gitignored
  out/clients/                    # generated QR/profile artifacts, gitignored
  out/clients-home/               # generated home QR/profile artifacts, gitignored
  out/clients-emergency/          # generated emergency artifacts, gitignored
  out/clients-channel-b/          # generated Channel B artifacts, gitignored
  out/clients-channel-c/          # generated Channel C artifacts, gitignored
  out/clients-channel-d/          # generated Channel D NaiveProxy lab artifacts, gitignored
  out/channel-d-naiveproxy/       # locally built Channel D Caddy binary, gitignored
  out/<service-egress>/           # private service artifacts, gitignored

modules/
  routing-core/
  ghostroute-health-monitor/
  traffic-observatory/
  traffic-intelligence/
  ghostroute-console/
  mac-privacy-guard/
  dns-catalog-intelligence/
  performance-diagnostics/
  reality-sni-rotation/
  client-profile-factory/
  secrets-management/
  recovery-verification/
  shared/

scripts/
  README.md                       # reserved for future cross-repo utilities

docs/
  architecture.md
  operational-modules.md
  getting-started.md
  troubleshooting.md
  future-improvements-backlog.md
```

Подробная физическая карта модулей: [docs/operational-modules.md](docs/operational-modules.md).
Глобальный README остаётся верхнеуровневым workflow; внутри `modules/` лежат
локальные overview по реализации каждого модуля. Карта Ansible-деплоя по
компонентам router/VPS описана в [ansible/README.md](ansible/README.md).

---

## Быстрый старт

```bash
# Base router deploy через активный router access profile.
# Удаленно сначала используем gitignored secrets/router.env.
./deploy.sh

# Только из домашней LAN можно разово переопределить LAN-IP:
# ROUTER=<router_lan_ip> ./deploy.sh

# Channel A router layer: sing-box, dnscrypt-proxy, reboot-safe REDIRECT routing
cd ansible
ansible-playbook playbooks/20-stealth-router.yml

# Ручной Channel B home-first add-on на роутере
ansible-playbook playbooks/21-channel-b-router.yml

# Ручная VPS device-client линия для direct-mode B
ansible-playbook playbooks/11-channel-b-vps.yml

# Ручной Channel C1 home-first add-on на роутере
ansible-playbook playbooks/22-channel-c-router.yml

# Optional Channel D router-native NaiveProxy lab на роутере
../modules/routing-core/bin/build-channel-d-caddy
ansible-playbook playbooks/24-channel-d-router.yml

# End-to-end verification: VPS + router
ansible-playbook playbooks/99-verify.yml
cd ..

# Local health snapshot
./verify.sh
./modules/ghostroute-health-monitor/bin/router-health-report
```

`20-stealth-router.yml` также ставит reboot hooks, optional selected full-VPS
TPROXY/dnsmasq policy и catalog scripts для Channel A (`firewall-start`,
`cron-save-ipset`, `domain-auto-add.sh`, `update-blocked-list.sh`), чтобы
REDIRECT, selected full-VPS rules и накопленный `STEALTH_DOMAINS` переживали
reboot роутера и Merlin firewall rebuild.

`21-channel-b-router.yml` — add-on для Channel B: отдельный домашний XHTTP ingress
и локальный router relay в sing-box Reality upstream без изменения Channel A REDIRECT.

Traffic и observability:

```bash
# Быстрая проверка счётчиков за сегодня без разбивки по назначениям
# и диагностики ошибок маршрутизации.
./modules/traffic-observatory/bin/traffic-summary --json today

# Машинный контракт Console accounting: traffic-evidence -> traffic-facts v3.
./modules/traffic-observatory/bin/traffic-evidence --json today
./modules/traffic-observatory/bin/traffic-facts --json today

# Главный usage-отчёт: exits, устройства, Home Reality ingress clients,
# популярные назначения и проверки ошибок маршрутизации.
./modules/traffic-observatory/bin/traffic-report today
./modules/traffic-observatory/bin/traffic-report yesterday
./modules/traffic-observatory/bin/traffic-report week
./modules/traffic-observatory/bin/traffic-report month

# Быстрая проверка Channel A/B/C без полного дневного отчёта.
./modules/traffic-observatory/bin/traffic-report check

# Безопасный operational snapshot для человека/LLM.
./modules/ghostroute-health-monitor/bin/router-health-report
```

Сводка помогает быстро проверить счётчики и построить график при отсутствии
измерений по клиентам. Итоги на Dashboard публикует полный сборщик.
Машинный accounting Console читает `traffic-facts` v3 из raw
`traffic-evidence`; `traffic-report` остаётся operator/debug отчётом: сколько
ушло через VPS, сколько осталось на home WAN, какие устройства и Home Reality
ingress clients были активны, какие сайты/приложения популярны и не появились
ли ошибки маршрутизации. Подробно:
[modules/traffic-observatory/docs/traffic-observability.md](modules/traffic-observatory/docs/traffic-observability.md).
Суточный отчёт оператора пропускает целиком строки с ошибками UTF-8 или
нулевым байтом и выводит в stderr только их количество. Счётчики событий
в таком отчёте неполные. Проверьте ошибки накопителя перед оценкой следующего
интервала. Журналы на роутере и объёмы в `traffic-facts` остаются без изменений.
[Traffic Intelligence](modules/traffic-intelligence/README.md) готовит на VPS
итоги за выбранные периоды. Отдельно модуль формирует метки, объяснения
и предложения для страницы `/intelligence`. Просмотр этих рекомендаций
сохраняет исходные объёмы и правила маршрутизации.
Байты Home Reality профилей входят в trusted pipeline только когда ingress
counter привязан к профилю (`home_reality_samples` -> `Home Reality ingress`
или sing-box destination facts). Непрофильные `remote:*` ingress counters
остаются диагностикой и не считаются client-observed traffic; Console не
возвращает legacy estimated Apple/iCloud-style destination allocation без
реального DNS/flow evidence.

Модуль мониторинга работоспособности:

```bash
# После deploy.sh или Ansible можно вручную собрать локальный health sample.
ssh admin@<router_lan_ip> '/jffs/scripts/health-monitor/run-once'

# Primary storage на роутере:
ssh admin@<router_lan_ip> 'cat /opt/var/log/router_configuration/health-monitor/summary-latest.md'
ssh admin@<router_lan_ip> 'cat /opt/var/log/router_configuration/health-monitor/alerts/$(date +%F).md'
ssh admin@<router_lan_ip> 'cat /opt/var/log/router_configuration/health-monitor/status.json'

# Единый router+VPS отчет с control machine.
./modules/ghostroute-health-monitor/bin/ghostroute-health-report
./modules/ghostroute-health-monitor/bin/ghostroute-health-report --save
```

Модуль read-only относительно production routing state. Он пишет только
локальные отчеты и внутренние алерты на диск роутера. Primary path:
`/opt/var/log/router_configuration/health-monitor`; fallback:
`/jffs/addons/router_configuration/health-monitor`.
Плановый сбор идет раз в час; для свежего среза вручную используется
`/jffs/scripts/health-monitor/run-once`.
VPS observer хранит свой local-only статус на VPS в
`/var/log/ghostroute/health-monitor`. Единый `ghostroute-health-report --save`
сохраняет latest/history на роутере в `health-monitor/global/` и чистит history
старше 31 дня.

Как читать алерт на диске роутера:

1. Сначала проверить `STATUS_OK` / `STATUS_FAIL`.
2. Потом открыть `summary-latest.md`.
3. Потом открыть `alerts/<today>.md`.
4. В `raw/<today>.jsonl` идти только за точными evidence.
5. После ручного восстановления запустить `run-once` или дождаться следующего
   часового цикла и убедиться, что вернулся `STATUS_OK`; историю алертов не удалять.

Ожидаемые инварианты:

- LAN TCP для `STEALTH_DOMAINS` и `VPN_STATIC_NETS` редиректится на `:<lan-redirect-port>`.
- LAN UDP/443 для этих наборов отклоняется, чтобы форсировать TCP fallback.
- Remote QR/VLESS-клиенты подключаются к домашнему белому IP на `:<home-reality-port>`, не напрямую к VPS.
- Router-side `sing-box` принимает `reality-in` на `0.0.0.0:<home-reality-port>`.
- Non-selected mobile profiles сохраняют managed split: managed destinations
  route to `reality-out`, non-managed destinations route to `direct-out`.
  Selected Channel A full-VPS profiles отправляют private/local direct, а
  остальной internet-bound traffic через `reality-out`.
- Managed/foreign DNS идёт через `dnsmasq -> dnscrypt-proxy -> sing-box SOCKS -> reality-out`; RU/direct/default DNS остаётся на домашнем/RF/default resolver path.
- `dnscrypt-proxy` на `127.0.0.1:<dnscrypt-port>` — load-bearing локальная
  зависимость managed DNS. Если listener исчезает, LAN/Wi-Fi managed domains и
  home-first A/B/C/D могут выглядеть сломанными одновременно, даже когда
  listeners/iptables зелёные. Channel M сохраняет отдельную служебную политику и не
  использует managed DNS split. `/jffs/scripts/dnscrypt-watchdog.sh` проверяет
  listener каждую минуту и перезапускает только dnscrypt-proxy. Обе проверки
  слушателей реагируют на первый сбой. При успешной проверке они больше
  не записывают счётчик на USB. Init path и
  GhostRoute runtime supervisor также выставляют `vm.overcommit_memory=1` перед
  стартом, чтобы Entware Go `dnscrypt-proxy2` мог зарезервировать runtime heap
  после перезагрузки роутера. `services-start` теперь только делегирует boot
  recovery supervisor-у, а не содержит отдельные start-блоки каналов.
- `STEALTH_DOMAINS` и `VPN_STATIC_NETS` существуют.
- `VPN_DOMAINS`, `RC_VPN_ROUTE`, `0x1000`, active `wgs1` и active `wgc1` отсутствуют.

---

## Клиентские QR и VLESS-профили

Профили генерируются локально из Ansible Vault:

```bash
./modules/client-profile-factory/bin/client-profiles generate
./modules/client-profile-factory/bin/client-profiles open
```

Артефакты лежат в `ansible/out/clients/`: `iphone-*.png`, `macbook.png`, соответствующие `.conf` файлы и локальная галерея `qr-index.html`.

`router.conf` по-прежнему смотрит напрямую на VPS, потому что это identity самого роутера для outbound. `iphone-*` и `macbook` профили сначала смотрят на домашний белый IP.

Нельзя коммитить или вставлять в чат реальные VLESS URI, UUID, Reality keys, short IDs, admin paths или QR payloads. В документации допустимы только fake placeholders.

Подробно: [modules/client-profile-factory/docs/client-profiles.md](modules/client-profile-factory/docs/client-profiles.md) и [modules/secrets-management/docs/secrets-management.md](modules/secrets-management/docs/secrets-management.md).

---

## Архитектурные решения (ADR)

GhostRoute использует короткие ADR для решений, влияющих на routing behavior,
runtime layout, secret handling, public command structure и monitoring contract.

| ADR | Решение |
|---|---|
| [0001](docs/adr/0001-module-native-repo.md) | Хранить репозиторий как module-native, а не как набор скриптов. |
| [0002](docs/adr/0002-scripts-reserved-policy.md) | Резервировать `scripts/` под будущие cross-module утилиты. |
| [0003](docs/adr/0003-local-only-health-alerts.md) | Health alerts остаются локальными и read-only по умолчанию. |
| [0004](docs/adr/0004-deprecated-wireguard-cold-fallback.md) | WireGuard сохраняется только как явный cold fallback. |
| [0005](docs/adr/0005-secrets-outside-git.md) | Реальные креды и generated artifacts остаются вне git. |
| [0006](docs/adr/0006-channel-terminology-and-manual-fallbacks.md) | Зафиксирована терминология каналов и отсутствие automatic B/C failover. |
| [0007](docs/adr/0007-channel-b-production-channel-c-planned.md) | Зафиксирована текущая B/C channel maturity. |
| [0008](docs/adr/0008-channel-c-live-compatibility-and-native-naive-blocker.md) | Зафиксирована Channel C live compatibility и блокер native Naive. |
| [0009](docs/adr/0009-managed-dns-dnscrypt-backed-forwarder.md) | Managed DNS остаётся на dnscrypt-backed forwarding; public VPS 443 открыт под Reality, public DNS 53 закрыт. |
| [0010](docs/adr/0010-channel-a-selected-full-vps.md) | Channel A selected full-VPS override для выбранных домашних Wi-Fi/LAN устройств и Home Reality профилей. |
| [0011](docs/adr/0011-whitelist-mode-posture.md) | Определить границы режима белого списка. |
| [0012](docs/adr/0012-separate-post-quantum-transport-and-identity.md) | Разделить гибридный обмен, проверку подлинности и совместимость профилей. |
| [0013](docs/adr/0013-release-quality.md) | Разделить проверку полноты учёта, доменов и приложений. |

Полный индекс и условия добавления нового ADR: [docs/adr/](docs/adr/).

---

## Документация

[Инженерный план маршрутизации и восстановления](docs/routing-assurance-roadmap.md).

- [README.md](README.md) - English overview
- [ansible/README.md](ansible/README.md) - control plane для deploy, Vault, QR/profile generation и live verification
- [docs/operational-modules.md](docs/operational-modules.md) - canonical module map и operating surfaces
- [docs/archive/roadmaps/architecture-improvement-roadmap-2026-04-26.md](docs/archive/roadmaps/architecture-improvement-roadmap-2026-04-26.md) - архивный roadmap архитектурных/security улучшений
- [docs/adr/](docs/adr/) - короткие architecture decision records
- [docs/architecture.md](docs/architecture.md) - текущая routing architecture
- [modules/routing-core/docs/network-flow-and-observer-model.md](modules/routing-core/docs/network-flow-and-observer-model.md) - подробная схема потоков и кто что видит
- [modules/traffic-observatory/docs/traffic-observability.md](modules/traffic-observatory/docs/traffic-observability.md) - traffic reports, популярность устройств/приложений и проверки ошибок маршрутизации
- [modules/ghostroute-health-monitor/docs/stealth-monitoring-implementation-guide.md](modules/ghostroute-health-monitor/docs/stealth-monitoring-implementation-guide.md) - реализация модуля мониторинга работоспособности
- [modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md](modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md) - алерты на диске роутера и recovery runbook
- [modules/performance-diagnostics/docs/routing-performance-troubleshooting.md](modules/performance-diagnostics/docs/routing-performance-troubleshooting.md) - диагностика и фиксы производительности LTE/Home Reality
- [modules/routing-core/docs/channel-routing-operations.md](modules/routing-core/docs/channel-routing-operations.md) - day-2 operations и переключение каналов
- [modules/routing-core/docs/stealth-channel-implementation-guide.md](modules/routing-core/docs/stealth-channel-implementation-guide.md) - реализованный VLESS+Reality guide
- [modules/dns-catalog-intelligence/docs/domain-management.md](modules/dns-catalog-intelligence/docs/domain-management.md) - управление domain/static-network каталогами
- [modules/dns-catalog-intelligence/docs/stealth-domains-curation-audit.md](modules/dns-catalog-intelligence/docs/stealth-domains-curation-audit.md) - advisory-аудит curation для STEALTH_DOMAINS
- [modules/secrets-management/docs/secrets-management.md](modules/secrets-management/docs/secrets-management.md) - vault, local secrets и pre-push scan
- [modules/client-profile-factory/docs/client-profiles.md](modules/client-profile-factory/docs/client-profiles.md) - VLESS/Reality QR workflow
- [docs/troubleshooting.md](docs/troubleshooting.md) - диагностика инцидентов

---

## License

[MIT](LICENSE) - Copyright (c) 2025 Denis Ermilov
