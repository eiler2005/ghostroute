# Traffic Intelligence

[All modules / Все модули](../README.md) · [System map](../../docs/architecture.md#system-map) · [Карта системы](../../docs/architecture.md#карта-системы)

Traffic Intelligence owns the arithmetic behind traffic reports. It consumes
[observations and facts](../traffic-observatory/README.md), prepares results
on the VPS and supplies [Console](../ghostroute-console/README.md) and the CLI.

| Component | Input → output | Исполнение |
|---|---|---|
| [Reader](vps/fresh-pair.py) · [timer](vps/ghostroute-traffic-feed.timer) | Router RAM → matching facts and evidence | VPS забирает наблюдения каждые пять минут через ограниченный канал |
| [Watcher](bin/traffic-watch.mjs) | Verified pairs → recent evidence, types and release quality | Изолированный процесс проверяет пару без сетевого доступа |
| [Accounting](lib/accounting/) | Counters and facts → client totals, attribution and history | Библиотека работает внутри сборщика. Только сборщик записывает итоги в SQLite |
| [Quality](bin/release-quality.mjs) · [catalog review](bin/catalog-gaps.mjs) | Private results → checks and proposals | Отчёты и предложения. Для изменения каталога требуется отдельное решение оператора |
| [Recognition diagnostics](docs/opportunities.md) · [Разбор пропусков](docs/opportunities.md#ru) | Private CLI for missing names, TCP continuity, UDP evidence and hourly comparisons | Разбор пропусков, повторных наблюдений TCP и признаков UDP со сверкой часов в CLI |
| [DNS and TLS comparison](docs/names-pilot.md) · [Проверка имён](docs/names-pilot.md#ru) | Paired day or earlier cycles → private baseline, DNS, TLS and combined results | Суточное сравнение DNS и TLS на VPS без изменения рабочего каталога |

[Publication](../../docs/traffic-publication.md) · [Два цикла и пример расчёта](../../docs/traffic-publication.md#ru) · [Release Quality](../../docs/release-quality.md) · [Качество релиза](../../docs/release-quality-ru.md) · [ADR 0013](../../docs/adr/0013-release-quality.md)

[Service categories and UDP evidence for one hour](docs/opportunities.md#one-hour-of-service-diagnostics) · [Часовой отчёт о сервисах и UDP](docs/opportunities.md#часовая-диагностика-сервисов)

## Reading the results · Как читать результаты

The worker publishes `release-quality.json` for the CLI and the two traffic
pages. Its private slot history stays on the VPS. Run
`./tests/run-traffic.sh --release-quality` from the repository root.
The [catalog review](bin/catalog-gaps.mjs) reports `slotCoverage` for the
requested one to seven days (default 72 hours). Missing bins or excluded rows give
`partial`. Even `all_slots_observed` establishes presence only. Short raw
retention can make this review partial. Keep the requested window explicit.

Анализатор публикует общую сводку для CLI и обеих страниц трафика.
В закрытом отчёте каталога `slotCoverage` показывает фактические границы
и число интервалов за выбранные 1–7 суток (по умолчанию 72 часа).
Пропуски или исключённые строки дают `partial`. Наличие данных во всех интервалах
само по себе не доказывает полноту опросов.

The release reader validates each window in bytes before returning
`periods[].namedTraffic` to Console. Catalog apps, shared infrastructure
(including CDNs), background services and other named traffic must add up
to the named total without overlap. Each share uses that total. The reader
omits the breakdown for zero named bytes or an incomplete partition. The
release thresholds and the recent poll sample are independent of this view.

Для каждого периода Traffic Intelligence сверяет байты до округления.
Приложения из каталога, общая инфраструктура (включая CDN), фоновые службы
и прочий трафик с доменом в сумме дают весь объём с доменом. Он же служит
знаменателем долей. При нулевом объёме или неполной разбивке Console
скрывает диаграмму. Условия выпуска и выборка последних опросов сохраняются.

[Traffic Intelligence on the VPS](../../docs/traffic-types.md#english) ·
[Архитектура и эксплуатация](../../docs/traffic-types.md#русский)

Desktop, mobile and the offline CLI can read recent results while the
collector is still recalculating SQLite history. Compare the same period
and device set.

Свежие наблюдения доступны на компьютере, телефоне и в CLI даже во время
пересчёта истории. Перед сравнением проверьте период и состав устройств.

[Peer transfers and downloads](../../docs/traffic-types.md#peer-transfers-and-downloads)
use existing flow evidence on the VPS. The diagnostic type cannot create a
name, a catalog entry or credit toward a release threshold.
[Передачи между пирами и загрузки](../../docs/traffic-types.md#передачи-между-пирами-и-загрузки)
определяются на VPS по уже собранным потокам. Гипотезы о типе не повышают
долю подтверждённых имён и приложений.

The private worker status also includes [UDP service estimates](../../docs/traffic-types.md#udp-service-estimates-on-the-vps).
The [tests](tests/udp-services.test.mjs) cover conflicting stream evidence,
range overlaps, time windows and separation from the release decision.
В закрытой сводке VPS есть [оценка UDP-сервисов](../../docs/traffic-types.md#оценка-udp-сервисов-на-vps).
Тесты проверяют противоречия в потоке, пересечения диапазонов, границы
окна и независимость критериев допуска.

The [bounded v2 trial](../traffic-observatory/docs/traffic-intelligence-v2.md)
compares one optional reader at a time. The earlier
[name observation trial](../traffic-observatory/docs/name-trial.md#measurement)
compares the usual collector, additional DNS replies, connection names
and both readers together. [Сравнение источников имён](../traffic-observatory/docs/name-trial.md#проверка-источников-имён).

The [paired TCP trial](../traffic-observatory/docs/tcp-shadow.md#english)
measures additional TLS names on identical v3 flow samples.
[Парное сравнение TCP](../traffic-observatory/docs/tcp-shadow.md#русский)
отделяет прирост распознавания от изменений объёма трафика.

<a id="volume"></a>
### Flow volume · Объём потоков

The read-only feed can attach one private `flow_volume_receipt` to the latest
evidence. Only a sampled output cap with intact input qualifies. The watcher
checks the count and retained bytes against the corresponding facts. It saves
at most 288 clipped aggregates in a separate section of the existing private
history. The worker combines them by slot with verified polls for the rolling
`volume` view. It never writes a synthetic fact or a complete poll receipt.
A retry cannot add bytes twice. Conflicting slots fail closed. No new router
process, persistent write or SSH command is required.

Deploy the matching feed, watcher, diagnostic reader and Console from the
tested revision. Keep a versioned copy of each program and the preceding
private diagnostic state. Verify the feed timestamp, `release-quality status`,
the last verified poll and both traffic pages. To roll back, restore the prior
feed unit, activate the preceding analyzer and its matching diagnostic reader,
then restore the prior Console image. Preserve the history and SQLite files.
Older readers ignore optional fields. [Example and limits](../../docs/release-quality.md#observed-flows-and-verified-polls).

Считыватель на VPS передаёт объём исключённых групп в отдельном подтверждении
`flow_volume_receipt` только для последнего опроса с целым входом. Анализатор
сверяет количество строк и байты с фактами. В отдельной части закрытой истории
хранится до 288 сводок с ограниченной детализацией. В `volume` каждый интервал
учтён один раз. При конфликте публикация останавливается. Фиктивные факты и
подтверждения полных опросов не создаются. Процессы роутера, команды SSH
и запись на USB остаются прежними.

Устанавливайте проверенные версии считывателя, анализатора, диагностики
и Console вместе. Сохраните версии программ и предыдущую историю диагностики.
Проверьте время поступления данных, `release-quality status`, последний полный
опрос и обе страницы трафика. Для отката верните прежний сервис сбора,
анализатор, совместимую диагностику и предыдущий образ Console. Сохраните
историю и SQLite. Старые версии пропускают дополнительные поля.
[Пример и ограничения](../../docs/release-quality-ru.md#наблюдаемые-потоки-и-полные-опросы).

## Profile activity · Активность профилей

[Profile activity](lib/accounting/profile-activity.mjs) groups verified
connection events by client key in the accounting writer. A counter supplies
bytes only at its measured scope. The approved app catalog classifies named
destinations. Event counts stay outside byte totals and release coverage.
See [client examples](../ghostroute-console/docs/client-traffic.md#profiles-and-connections).

Библиотека учёта группирует подтверждённые соединения по ключу профиля.
Объём берётся из счётчика на том уровне, где он измерен. Приложения
определяет утверждённый каталог. Число событий не влияет на байты
и показатели качества выпуска. [Примеры в Console](../ghostroute-console/docs/client-traffic-ru.md#профили-и-соединения).

## Data ownership

Name evidence and application attribution run in order on the VPS in the
same pass. [Name evidence](lib/traffic-name-evidence.mjs) validates the source
and selects DNS, a connection host or neither. [Coverage](lib/traffic-coverage.mjs)
counts the selected bytes before [application matching](lib/app-family.mjs).
The catalog can decline a match but cannot change the measured domain.
Consensus across several possible names can support an app estimate only.
It contributes to neither H nor A. Changing an app rule needs no new router
observation to compare both versions on retained evidence.

[Accounting](lib/accounting/) runs on the VPS inside the scheduled collector.
The collector supplies transport, the existing database connection and a
single writer. The library normalizes v3 facts, reconciles counter intervals,
groups client, channel and destination bytes and prepares dashboard windows.
The writer prepares recurring SQL inserts once per connection. It reads
normalized flows with a cursor and reduces sample evidence to the application
contribution before grouping. Lane summaries use one time bucket at a time.
Memory still depends on the number of winning facts and distinct destinations.
The [replay check](lib/accounting/bucket-replay.mjs) compares the ordered
contributions and both persisted five-minute tables. A match saves two
rewrites. An updated raw reference remains available in the source fact.
Later windows read the persisted layers in the same transaction. See the
[collector contract](../ghostroute-console/docs/data-pyramid.md#collector-contract).

For [late LAN polls](../ghostroute-console/docs/data-pyramid.md#late-lan-polls-across-midnight),
the writer accepts only a fully verified, previously absent timestamp. A
partial match stays visible as a gap. A pending rebuild is recorded with
the insert and cleared with the rebuilt traffic tiers, including a change
of week or month. The DNS window stays fixed. If only daily history remains,
preserve the existing total and reconcile the raw rows separately.

Client totals and route splits use measured volume. Destination rankings
can include detail even when a client or traffic class has no volume sample.
The writer tracks the most recent observation across buckets. If a correction
removes the last fact of the current Moscow day, it also clears the affected
volume and destination buckets. Replaying a previous marker format requires
retained v3 evidence in the affected period before extending the rebuild.

[Daily client volume](lib/accounting/daily-counter-volume.mjs) uses a trusted
device counter for one Moscow day, client and channel. Other channels and
days keep their own measurements. The day, week and month views apply this
choice before summing. Daily channel history and the [budget forecast](lib/accounting/budget-history.mjs)
read the same selection. The forecast uses completed days only.

The isolated worker reads the paired snapshots independently for the rolling
Traffic Intelligence card. Neither path changes routing.

[Live totals](lib/accounting/live-events.mjs) use the same classification
inputs as the event list. The VPS writer adds a covering index per stream.
The reader counts repeated events in each group and keeps the original
order for the visible page. Raw evidence stays outside the indexes.
For the default service preview the reader classifies up to 4,096 candidates
in page order. A match beyond the page proves that another page exists.
Only exhausting the input proves an exact total. Hitting the limit leaves
the total unknown, even when the preview found no matches. The full view
uses the original exact query.

[Flow sessions](lib/accounting/flow-session-sql.mjs) share the same eligibility
rules for the daily list and its SQLite index. The index selects visible
sessions by snapshot and observation time. The diagnostic view can still
read every row. An observation needs an absolute timestamp.

Console reads these results. The [measurement guide](../../docs/traffic-types.md#dashboard-measurements)
defines each denominator and explains how earlier snapshots remain usable.
Test the data layer from the repository root with the pinned Node version.
The tests use synthetic data and in-memory SQLite. They need no Console
installation, running web server, router or VPS.

```sh
./tests/run-traffic.sh --intelligence
```

## Ответственность за данные

На VPS за один проход выполняются два этапа. Сначала
[проверка имени](lib/traffic-name-evidence.mjs) выбирает DNS, имя соединения
или отсутствие имени. [Учёт](lib/traffic-coverage.mjs) фиксирует байты до
[определения приложения](lib/app-family.mjs). Правило приложения может
отклонить совпадение, но не может изменить имя. Согласие нескольких
возможных имён даёт только оценку приложения за пределами H и A.
Версии каталога можно сравнить на сохранённых фактах без повторного сбора.

В [ограниченном пилоте v2](../traffic-observatory/docs/traffic-intelligence-v2.md#русский)
источники имён работают по очереди. Сетевой каталог помогает описать
назначения без имени. Он не меняет значения H/F и A/H.

Библиотека [учёта трафика](lib/accounting/) работает на VPS внутри штатного
сборщика. Сборщик отвечает за доставку и единственное подключение для записи.
Библиотека обрабатывает факты v3, устраняет повторы, сверяет интервалы,
группирует байты по клиентам, каналам и назначениям и готовит сводки.
Сборщик готовит повторяющиеся SQL-команды один раз на подключение. Он читает
нормализованные потоки по одному, определяет приложение до группировки и
обрабатывает сводки по каналам по одному интервалу. Расход памяти зависит
от числа отобранных фактов и уникальных назначений.
[Проверка интервалов](lib/accounting/bucket-replay.mjs) сверяет вклад фактов
в исходном порядке и обе сохранённые пятиминутные таблицы. При совпадении
интервал можно использовать повторно. Новая ссылка на строку журнала
сохраняется в исходном факте. Остальные сводки читают сохранённые данные
в той же транзакции. Подробнее в [описании сборщика](../ghostroute-console/docs/data-pyramid.md#collector-contract).

Для [поздних опросов LAN](../ghostroute-console/docs/data-pyramid.md#late-lan-polls-across-midnight)
импорт принимает только целые проверенные группы с отсутствующей отметкой
времени. Частичное совпадение остаётся пропуском. Вместе с фактами сохраняется
задание пересчёта. Оно снимается в транзакции обновления сводок трафика,
включая переход недели и месяца. Окно DNS остаётся прежним. Если сохранились
лишь суточные итоги, их нужно сохранить и сверить исходные строки отдельно.

Для итогов по устройствам и маршрутам используется измеренный объём.
Рейтинг направлений может содержать детализацию и при отсутствии замера
объёма для устройства или категории. Время последней активности берётся
по самому позднему наблюдению во всех интервалах. Если исправление убирает
последний факт за текущие московские сутки, сборщик очищает затронутые
интервалы объёма и направлений. При старом формате маркера для расширения
пересчёта нужны сохранившиеся данные v3 за соответствующий период.

Для [дневного объёма](lib/accounting/daily-counter-volume.mjs) приоритет
счётчика устройства действует в пределах одних московских суток, одного
клиента и одного канала. У других дней и каналов остаются свои измерения.
Для дня, недели и месяца источник выбирается до сложения. Дневная история
каналов и [прогноз бюджета](lib/accounting/budget-history.mjs) используют
тот же выбор. В прогноз входят только завершённые дни.

Отдельный процесс читает пары снимков для скользящего окна Traffic Intelligence.
Маршрутизация остаётся за пределами обоих расчётов.

[Счётчики Live](lib/accounting/live-events.mjs) и строки списка используют
одни и те же признаки классификации. Сборщик на VPS создаёт покрывающий
индекс для каждого потока. Подсчёт учитывает каждое событие в группе.
Порядок строк на странице сохраняется. Исходные данные диагностики
в индексы не попадают.
Для краткого списка фоновых событий модуль проверяет до 4 096 кандидатов
в порядке вывода. Дополнительное совпадение подтверждает наличие следующей
страницы. Точный итог известен только после проверки всей выборки. Если
достигнут лимит, итог остаётся неизвестным даже при пустом списке.
Полный список по-прежнему использует точный запрос.

Дневной список [сеансов](lib/accounting/flow-session-sql.mjs) и его индекс
используют одни правила отбора. Индекс помогает выбрать видимые сеансы
по снимку и времени события. Диагностике по-прежнему доступны все строки.
Для отнесения события к суткам нужна абсолютная отметка времени.

Console получает готовые показатели. [Описание измерений](../../docs/traffic-types.md#измерения-на-dashboard)
помогает сверить суммы и старые снимки. Команда выше запускает тесты
данных на синтетических примерах с SQLite в памяти. Для них достаточно
версии Node из `.nvmrc`.

### Regression tests / Регрессионные проверки

Run `./tests/run-traffic.sh --all` for the offline reader, USB, analyzer,
SQLite and browser suites. Use the pinned Console Node release and Python 3.
The [catalog](tests/test_network_catalog.py), [aggregation](tests/network-catalog.test.mjs),
[private view](tests/traffic-detail-view.test.mjs) and [trial](tests/name-trial.test.mjs)
fixtures cover source failure, byte conservation, ambiguous aliases, admission
gaps, handoff order and validation on a separate window. Linux additionally
exercises the tmpfs and child lifetime checks.

Команда `./tests/run-traffic.sh --all` запускает локальные проверки сбора,
USB, аналитики, SQLite и интерфейса. Нужны версия Node из Console и Python 3.
Отдельные тесты проверяют отказ сетевого каталога, сохранение сумм,
конфликты адресов, пропуски запуска, передачу на следующем опросе и
приёмку на независимом окне. Проверки tmpfs и завершения дочернего
процесса требуют Linux.

The [replay tests](tests/incremental-windows.test.mjs) check which changes
invalidate a bucket. The [SQLite writer tests](../ghostroute-console/app/tests/traffic-writer.test.mjs)
compare 45 traffic and three DNS payloads to forced recomputation with the same
inputs and clock. Run both suites with `./tests/run-traffic.sh --code-coverage`
after installing Console dependencies.

Тесты интервалов проверяют, когда нужен пересчёт. Тесты записи в SQLite
сравнивают содержимое 45 сводок трафика и трёх сводок DNS с принудительным
пересчётом при одинаковом времени и входных данных. Команда выше запускает
обе группы после установки зависимостей Console.

The [counter tests](tests/counter-ownership.test.mjs) cover interval replacement,
gaps and duplicates. The [route history tests](../ghostroute-console/app/tests/route-evidence-history.test.mjs)
exercise repairs across midnight, independent week and month summaries,
and missing historical inputs.
The [day boundary tests](tests/daily-counter-volume.test.mjs) isolate a counter
replacement to its owner. The SQLite tests also check coincident periods,
rollover after raw expiry, partial history and repeated publication.

Тесты счётчиков проверяют замену интервалов, пропуски и повторы. Тесты
истории маршрутов охватывают пересчёт через полночь, независимые сводки
за неделю и месяц и отсутствие старых исходных данных.
Тесты дневных объёмов ограничивают замену её владельцем. Проверки SQLite
сравнивают периоды с совпадающими границами, переход через полночь после
удаления исходных показаний, неполную историю и повторную публикацию.

| Check / Проверка | What the tests protect / Что проверяют тесты |
|---|---|
| [Live](tests/live-events.test.mjs) | Counts and preview order match the full stream. Sparse previews keep totals unknown. Проверяются лимит просмотра, одинаковые метки времени, фильтры, границы суток и планы запросов SQLite. |
| [Flow Explorer](tests/flow-session-sql.test.mjs) | The same rows remain in the same order during an index upgrade or rollback. Проверяются часовые пояса, повторы, повреждённые данные и исключение служебных счётчиков. |
| [Writer integration / Запись сводок](../ghostroute-console/app/tests/traffic-writer.test.mjs) | The real SQLite writer streams destination rows. Повторный запуск сохраняет суммы по каналам, счётчик фактов и содержимое сводок. |
| [Client counters / Счётчики](tests/accounting.test.mjs) | Replays cannot restart a daily baseline. Повтор старой сводки не увеличивает объём. Сутки определяются по времени Москвы. |
| [Network / Сеть](tests/network-windows.test.mjs) | A partial zero differs from missing data. Нулевое наблюдение LAN отличается от отсутствия данных. Обе стороны WAN должны совпасть со сводкой. |
| [Volume / Объём](tests/volume-invariants.test.mjs) | Route bytes reconcile even after rounding. Сумма маршрутов совпадает с объёмом, а доля известных назначений не зависит от WAN, устройств и длины списка. |
| [History / История](tests/coverage-history.test.mjs) | Missing slots, invalid evidence and batching retain their meaning. Смена недели, пропуски и разбиение на пакеты не искажают результат. |
| [Applications / Приложения](tests/application-coverage.test.mjs) | A service hint cannot prove a domain. Оценка типа трафика не увеличивает долю подтверждённых доменов. |
| [Name evidence / Источники имён](tests/name-stage.test.mjs) | Disabling the app catalog preserves names and byte counts per transport. Без каталога приложений имена и объёмы байтов по протоколам сохраняются. |

`./tests/run-traffic.sh --coverage` also tests the exporter boundary.
`./tests/run-traffic.sh --code-coverage` checks the 80% V8 line floor for
the loaded library including Console SQLite integrations. Install the app
dependencies first. The [full gate](../../docs/testing.md#code-coverage)
counts files the tests never load and checks each release module separately.
Keep GUI assertions in [Console](../ghostroute-console/app/tests/e2e/dashboard-volume.spec.ts).

Команда `--coverage` дополнительно проверяет обмен фактами между модулями.
Отдельный прогон `--code-coverage` проверяет порог 80% строк загруженной библиотеки
с учётом интеграционных тестов SQLite и требует установленных зависимостей
Console. Для проверки экрана используйте `./tests/run-traffic.sh --gui`.

## Application catalog

Dedicated education and messaging portals use exact host matches at medium
confidence. Check each published entry point against the service's own
documentation. The parent zone, subdomains, similar names, unverified APIs
and shared storage do not inherit that match. An explicit background or
system classification still vetoes client app credit.

Для отдельных учебных порталов и веб-мессенджеров применяются точные
совпадения со средней уверенностью. Проверяйте каждую точку входа по
документации сервиса. Правило не распространяется на родительскую зону,
поддомены, похожие имена, неподтверждённые API и общие хранилища. Явная
фоновая или системная метка по-прежнему исключает зачёт приложения.

The application catalog uses reviewed hostname suffixes on label boundaries.
For Google Meet, the [published media and API endpoints](https://knowledge.workspace.google.com/admin/meet/prepare-your-network-for-meet-meetings-and-live-streams)
`meet.turns.goog`, `workspace.turns.goog` and `meetings.googleapis.com` require
an exact match. Shared infrastructure, public STUN and child labels do not
qualify. A verified name can identify the service. It cannot prove a call
took place. A missing hostname remains missing.

Для Google Meet три [официальных имени для передачи медиа и API](https://knowledge.workspace.google.com/admin/meet/prepare-your-network-for-meet-meetings-and-live-streams)
выше требуют точного совпадения. Общая инфраструктура, публичный STUN и
вложенные поддомены не подходят. Подтверждённое имя указывает на сервис.
Оно не доказывает участие в звонке. Правило не восстанавливает пропущенные имена.

For example, dedicated media, API and legacy names in the
[public OK domain list](https://github.com/v2fly/domain-list-community/blob/master/data/ok)
can support the existing VK / Mail.ru family at medium confidence.
A media host does not identify a particular product or prove video playback.
Keep general hosting networks outside these rules. Review public lists offline
and test both similar-looking names and conflicting DNS candidates before
changing the catalog. No external list is downloaded at runtime.

The [VK](https://github.com/v2fly/domain-list-community/blob/master/data/vk)
and [group](https://github.com/v2fly/domain-list-community/blob/master/data/mailru-group)
lists supply selected media and messenger names. The
[Reddit list](https://github.com/v2fly/domain-list-community/blob/master/data/reddit)
supplies the main service and dedicated delivery domains. Shared CDN aliases,
corporate sites and payment products stay outside these additions.
For Signal, use [documented sharing and call endpoints](https://support.signal.org/hc/en-us/articles/360007320291-Firewall-and-Internet-settings)
and the [desktop client configuration](https://github.com/signalapp/Signal-Desktop/blob/main/config/production.json).
Leave support and update hosts out. Exclude advertising and telemetry names,
including [Reddit tracking endpoints](https://github.com/duckduckgo/tracker-radar/blob/main/domains/US/reddit.com.json),
from app totals and shared-address consensus. Their verified names still
count toward domain coverage. A hostname cannot separate tracking and
content delivered from different paths on the same host.

The client report, Dashboard, Clients, Channels and Apps share the same
eligibility checks. A small set of dedicated service hosts on shared
infrastructure requires an exact name. A parent zone, a subdomain containing
a brand keyword or a provider hint cannot transfer those bytes to the
product. Background and advertising observations stay in the sampled total.
A verified consensus can name a family while the individual domain stays
unknown. Measure app bytes against both all samples and named samples,
keeping the denominators explicit. Neither ratio measures WAN coverage.

Inputs:

- `traffic_facts` rows from Traffic Observatory / Console ingest.
- `traffic_dns_links` rows and DNS confidence fields.
- Optional `ip_enrichment_cache` rows for local-first IP/provider metadata.

Outputs:

- Coarse `traffic_class`: `client`, `personal_cloud`, `service_background` or
  `unclassified`.
- GUI lane/category axes:
  - `traffic_lane`: `client_observed`, `service_system`, `privacy_risk`,
    `shared_infra` or `unknown_review`;
  - `dns_category`: local purpose/category such as `system_push`,
    `personal_cloud`, `analytics`, `ads_tracking`, `cdn_shared` or
    `unknown_ip_only`.
- Fine category/provider labels such as Apple system, Firebase analytics, CDN,
  personal cloud, hosting/VPS-like or unknown.
- Advisory `decision_hint` values for human review. These are not applied
  firewall/routing actions.
- Console client lane read models:
  - `client_traffic_by_lane` for client/lane totals;
  - `client_destination_by_lane` for destination drilldown;
  - `client_route_evidence_defects` for destination-level route proof defects.

Home Reality encrypted ingress is classified as client-observed counter
evidence only. The module does not invent Apple/iCloud, Google/YouTube or other
destination labels for Home Reality profile bytes without DNS/flow evidence.

IP enrichment is local-first and advisory. The Console can join cached IP/ASN
metadata for IP-only destinations and map clear providers into coarse families
such as `messaging_platform`, `social_platform`, `meeting_platform`,
`cdn_cloud_hosting`, `google_infra`, `apple_infra` or `network_provider`.
ASN/provider evidence alone must not promote traffic to `service_system`,
`privacy_risk` or a blocking action; DNS/domain evidence or an explicit local
rule is required for stronger purpose labels. External OSINT/API adapters, if
added, must be disabled by default, rate-limited and cached, and must send only
IP/prefix values rather than client labels or traffic evidence.

App-family attribution follows the same evidence priority. Exact DNS, SNI or
domain matches win first. The most specific complete DNS suffix in the
catalog wins over a broader vendor entry. A generic first label alone can
supply only a category hint. If the byte row is IP/provider-only, local
`destination_enrichment` or `ip_enrichment_cache` provider/category hints may
assign a coarse family such as Apple/iCloud, Meta, Google, CDN/provider or
service/system. These hints belong in the detail view. A selected client's
aggregate residual remains `Other / uncategorized`. DNS query frequency
never allocates the remaining bytes. Historical estimates cannot raise the
named or catalog coverage shown on the Dashboard.

### Client DNS fallback

When prepared DNS and direct source lookups are empty, the Apps view may
need to check aliases. Traffic Intelligence resolves each distinct source
once per scan, including the observed address, device and profile. Query
IDs and destinations cannot identify a device. A bounded request-local map
holds at most 512 match decisions. It never holds DNS answers. The lookup
keeps newest-first order and decorates only the matching rows. DNS interest
remains separate from transferred bytes.

Когда по клиенту нет готовой сводки DNS и прямых совпадений, для страницы
приложений может потребоваться поиск по псевдонимам. Traffic Intelligence
разрешает источник с учётом адреса, устройства и профиля. Идентификатор
запроса и домен не определяют устройство. На время одного поиска сохраняется
до 512 решений о совпадении. Ответы DNS в этом кэше не хранятся. Порядок
от новых записей к старым сохраняется. Обрабатываются только совпавшие
строки. Запросы DNS не влияют на объём трафика.

### Private catalog review

The worker publishes [aggregate reasons for missing app labels](../../docs/traffic-types.md#why-a-verified-domain-can-lack-an-application)
without names. For a manual review of retained evidence, run with the
Console Node runtime from this module on a trusted host. Use a private
directory and a new filename. The command accepts an optional exclusive
end in epoch seconds and otherwise ends at the current second.

```sh
umask 077
node bin/catalog-gaps.mjs /private/snapshot.db --private --days 7 \
  --history /private/release-history.json > /private/catalog-review.json
```

The read-only query checks sample identity, byte conservation and retained
name evidence. Omit `--days` for 72 hours. A seven-day request covers 2,016
five-minute bins and cannot recover expired rows. It excludes duplicate sample IDs and invalid
rows, reports their count and stops on capacity overflow. It reads short
five-minute batches. Use a consistent snapshot for reproducible comparisons
because retention can change between batches. The top 100 ranks individual
hostnames by volume, with shares of H and F. Never publish this output in
Console, version control or external lookups. The report never edits rules.

The private ranking splits bytes by TCP and UDP and counts distinct occupied
five-minute slots and distinct Moscow dates (`observedDays`) per name.
The `impact` comparison removes the largest
identifiable connection across all its observed intervals. Grouped or
unidentified transfers stay in the totals and have a separate byte count.
The maximum possible gain assumes that all gaps could be classified correctly.

With the optional `--history` flag, use a regular private history file (up to
8 MiB) from the same cutoff as the database snapshot. `publication` compares
verified polls by exact timestamp, row count, total, direction and transport.
`recent` and `detail` sum only pairs that match on these fields. `namesChanged`
counts pairs with different named byte totals. `categoriesChanged` counts
different buckets at equal named volume. `equal` proves equal aggregates only.
Check `unverified`, `measurementMismatch`, `recentOnly` and `detailOnly` before
interpreting differences. These diagnostics cannot qualify a release.
If the 300,000-sample limit is reached, use shorter disjoint windows.

Закрытый рейтинг показывает TCP, UDP, число отдельных пятиминутных
интервалов и разных московских дат (`observedDays`) для каждого имени.
В сравнении `impact` из повторного расчёта
исключается крупнейшее идентифицируемое соединение за все его интервалы.
Байты без индивидуального подтверждения остаются в итогах и видны отдельно.
Предельный прирост предполагает точную классификацию всех пробелов.

Параметр `--history` включает сверку с закрытым файлом истории до 8 МиБ
на тот же момент, что и снимок базы. В `publication` суммы `recent` и `detail`
учитывают только подтверждённые пары с одинаковыми временем до миллисекунды,
числом строк, объёмом, направлениями и транспортом. `namesChanged` означает
разный объём именованных байтов, `categoriesChanged` — разные категории
при равном объёме именованных байтов. `equal` подтверждает совпадение сумм,
тождество конкретных имён требует отдельной проверки. Сначала проверьте
`unverified`, `measurementMismatch`, `recentOnly` и `detailOnly`. Этот отчёт
не даёт допуска к выпуску. При достижении лимита 300 000 образцов разделите
период на меньшие непересекающиеся окна.

Review editorial and community names against public product pages such as
[Sports](https://www.sports.ru/), [Habr](https://habr.com/ru/about/) and
[Smart-Lab](https://mediakit.smart-lab.ru/). A dedicated asset name can
support a family label at medium confidence. For Dzen, only two reviewed
asset hosts qualify outside the main domain. Other tenants, including
subdomains of those names, receive no application credit. Exclude common
telemetry labels and [shared delivery endpoints](https://learn.microsoft.com/en-us/azure/frontdoor/endpoint).

Для [анализа пропусков каталога](../../docs/traffic-types.md#почему-у-известного-домена-может-не-быть-приложения)
запустите команду выше на доверенном узле. Нужны закрытая папка и новое
имя файла. Можно указать время конца периода в секундах Unix, сама граница
исключается. Без `--days` проверяются 72 часа. Запрос за семь суток охватывает
2 016 интервалов в пределах сохранившейся детализации. Проверяются исходные
измерения, суммы байтов и подтверждение имени. Исключённые и повторяющиеся
строки считаются отдельно. Превышение
лимита завершает проверку без частичного результата. Для повторяемости
используйте согласованный снимок базы. Выборка читается по пять минут,
состав активной базы может меняться. Сто крупнейших имён с долями от H и F
предназначены только для оператора. Команда не добавляет правила. Не передавайте
результат в GUI, Git или внешние службы. Отдельно проверяйте владельца,
поддомены, телеметрию и общие сети доставки.

## Traffic coverage

For release acceptance run `./tests/run-traffic.sh --quality`. This
[separate live check](../../docs/traffic-quality.md) requires verified links
and current observations. The first stage needs at least 45% of measured
flow bytes to have a name, with a target of 60%. The calculation uses
the union of verified DNS and independent connection names. At least 80%
of those named bytes must map to a catalog application. Pure DNS below
80% remains visible even if the combined stage passes.

For exploration, run from the repository root with the Console Node runtime. Use one combined
report to avoid comparing different poll windows. The command prints only
aggregate counts, bytes, times and percentages.

```sh
./modules/traffic-observatory/bin/traffic-facts --json today --with-evidence |
  node modules/traffic-intelligence/bin/traffic-coverage.mjs
```

Pass `--since <ISO-time-with-zone>` to the Node command for a new observation
period. For a fixed diagnostic hour, use [`--hour` with a scheduled poll time](../../docs/traffic-quality.md#one-hour-from-the-regular-collector).
Use the first completed sample after a change. Compare equivalent
durations with similar traffic. A percentage with zero denominator is null.

| Metric | Numerator | Denominator |
| --- | --- | --- |
| `dns.namedPct` | Flow bytes with a usable DNS name, including qualified continuations | All measured flow bytes |
| `dns.exactClientPct` | Exact, high-confidence matches for that client | All measured flow bytes |
| `dns.connectionStartPct` | Names retained from a witnessed connection start | All measured flow bytes |
| `applications.ofNamedPct` | Named bytes matched to a client-facing catalog entry | Bytes with a usable DNS name |
| `applications.ofAllPct` | Same catalog matches | All measured flow bytes |
| `destinations.identifiedPct` | DNS plus verified connection host bytes without overlap | All measured flow bytes |
| `applications.ofIdentifiedPct` | App matches on identified names | Bytes with an identified name |
| `applications.attributedPct` | App matches including same-family consensus | All measured flow bytes |

`startEvidence` separates samples with an observed connection start from
those without one. `withStartPct` and `withoutStartPct` each measure identified
bytes within that population. Missing starts can reflect existing connections
or a gap in observation. A missing raw sample makes this breakdown unavailable.
The release minimum always uses the combined population.

Service and background facts retain their measured bytes and any qualified
domain. They contribute no client app bytes or meeting estimates. Both v3
coverage and the private `client-day` report also check each verified name
for background activity, even when the original row lacks a service flag.
The catalog must independently identify a client app. A background name
can veto that match even under a known vendor suffix.

On shared addresses v3 checks each candidate separately. A single background
candidate vetoes the entire app match. Unanimous client matches can supply
app-only credit in v3. The private RAM report retains the original
`app_bytes` and `app_pct` for direct comparison of single-name matches.
Where a complete verified shared set is available, `consensus_bytes` measures
its unanimous client matches. `app_with_consensus_pct` divides the sum of
the two disjoint amounts by all measured client bytes. A shared address still
contributes no domain. Older intervals with no retained set stay unchanged.
See the [RAM report contract](../traffic-observatory/docs/traffic-lab.md#client-intervals-in-ram).

`unidentified.bytes` is the difference between sampled and identified bytes.
Its `byTransport` and `byReason` breakdowns each add up to this difference.
Do not add them together. The reason is the available evidence at the time
of publication. `shared` includes app-only consensus, `rejected` indicates
unusable or conflicting metadata, `noStart` means the collector did not
verify creation, `noNameAtStart` means it witnessed creation without a
usable name and `unavailable` means the original sample was not supplied.
None of these diagnoses establishes whether a client used encrypted DNS.

Within unnamed UDP bytes, `unidentified.udp.largestClientBytes` and
`largestClientPct` show the largest contribution by channel and client
without exposing an identifier. `withoutStartBytes` counts missing starts.
`noClientAnswerBytes` counts bytes for which no successful answer for the
same client address and destination IP appears anywhere in the supplied
report. An answer to another client does not count. A stale or later
answer can reduce this diagnostic but cannot qualify a name. The last two
fields are null when their respective raw inputs are unavailable. These
overlapping figures explain the gap and never alter the release decision.

`unidentified.udp.byEvidence` partitions the same unnamed UDP bytes into
four exclusive groups. `startAndAnswer` has both observations, `startOnly`
has a connection start alone, `answerOnly` has a client answer alone and
`neither` lacks both. The four counts sum to `byTransport.udp`. Missing
sample evidence or an unavailable DNS table gives `null`. An empty table
means no answers were observed in the supplied report. Even when both
signals exist, they may have occurred too far apart to prove a name.

[Possible P2P video](../../docs/traffic-quality.md#possible-p2p-video-and-webrtc)
uses consecutive STUN observations and large bidirectional UDP flows.
`possibleP2pVideo` stays in the unidentified total. The optional local
`traffic-webrtc.mjs` check compares a browser capture with the same v3 report.
[Сверка с браузером](../../docs/traffic-quality.md#возможное-p2p-видео-и-проверка-webrtc)
помогает объяснить нагрузку без изменения доли распознанных доменов.

The diagnostic counts each positive `flow_sample` fact ID once. Client
counter volume, DNS popularity, provider guesses and residual allocations
cannot increase either numerator. A shared address never supplies a unique domain. If every eligible
same-client name resolves to one client-facing catalog family, its bytes can
appear in the app-only estimate with medium confidence.
`noAnswerInReportBytes` describes addresses absent from the returned answer
set. It cannot prove the device did not use DNS. Retention and clipping can
also remove answers. A small sample dominated by one transfer can change
both rates substantially.

Service-specific suffixes precede broad vendor families. A literal address
does not mask usable SNI. Conflicting explicit names remain unclassified.
The optional `--zoom-meetings-cidrs <local-file>` reads a locally reviewed
[IPv4 list](https://assets.zoom.us/docs/ipranges/ZoomMeetings.txt), one
prefix per line. It requires a matching [media transport](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0060548)
and an exact same-client service observation within the previous ten minutes
of the selected samples. `possibleMeetingBytesWithoutName` is an estimate,
excluded from DNS, application and billing totals. The diagnostic performs
no network lookup and installs no routing rules.

The supported offline bootstrap is iptoasn's `ip2asn-v4-u32.tsv.gz` snapshot.
Console imports it into `ip_prefix_catalog` and refreshes observed IPv4
destinations into `ip_enrichment_cache`; IPv6 and external provider adapters are
future follow-ups.

Unknown-domain review is file-first. Console can export the current review
queue with:

```bash
cd modules/ghostroute-console/app
npm run export:review-queue -- --window today --limit 100
```

The gitignored JSON/Markdown output under
`modules/ghostroute-console/data/review/` contains destination addresses,
current categories, byte weights, sample clients, route evidence defects and
device review states.
Use it as the LLM/offline-analysis input, then promote only stable findings into
deterministic local rules. The GUI should display and filter this queue, not ask
the operator to classify large traffic volumes one button at a time.

See [`docs/traffic-intelligence-layer-plan.md`](../../docs/traffic-intelligence-layer-plan.md)
for the schema boundaries, taxonomy, GUI plan and verification path.
