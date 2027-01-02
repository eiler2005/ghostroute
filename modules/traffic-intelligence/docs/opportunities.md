# Traffic Intelligence · Recognition diagnostics

[По-русски](#ru) · [Quality policy](../../../docs/release-quality.md) · [Module](../README.md)

See the [five-hour or daily comparison](names-pilot.md) for the temporary reader and the cutoff for mail and UDP estimates.

## One hour of service diagnostics

The optional [service reader](../lib/service-hour.mjs) runs on the VPS inside
the existing five-minute job. Verified polls feed two independent views.
The release reader supplies domain and application totals. The private
`report` command adds `serviceHour` without changing those totals, Console,
routing, router logging or the application catalog.

- Each named byte belongs to one category. High confidence requires a dedicated
  update host and strong name evidence. Medium confidence covers other update
  matches, cloud, shared CDN and service DNS endpoints. `serviceDns` measures
  flows to a named endpoint. It does not count DNS queries. Other names and
  unnamed bytes have separate totals. An endpoint gives no proof of a user's
  action, download or specific application.
- Within unnamed Full-VPS UDP, the network catalog gives an owner hint only.
  Missing or stale data falls back to unknown. Check `catalogPolls`.
  `withoutClientDns` and `probePool` can overlap. The latter counts potential
  connections with a recorded start and stream key, in bytes. It measures
  neither API coverage nor an increase in named bytes.
- The [endpoint tests](../tests/service-hour.test.mjs) exercise exact names,
  suffix boundaries and conflicting evidence. Reference lists include
  [Apple](https://support.apple.com/en-us/101555),
  [Windows](https://learn.microsoft.com/en-us/windows/privacy/windows-11-endpoints-non-enterprise-editions)
  and [Office](https://learn.microsoft.com/en-us/microsoft-365/enterprise/network-requests-in-office-2016-for-mac).

In a staged release with `pilot/retired` set to `closed` and no `pilot/first`,
put the opening Unix second (ten digits, remainder 60 modulo 300) in a
root-owned `pilot/service-hour`. Test with a separate output directory before
switching `current`. The timer reads the next 12 distinct closing polls, each
within 30 seconds of its slot. A further 15 minutes allow delayed receipts
for those same slots. `first` and `end` in the report are milliseconds.
Require `complete` and compare the totals with the verified ledger.
Quarantine and 24-hour expiry remove the affected contributions.
To end collection early, restore the previous verified `current` link.
Keep the diagnostic state for review.

## Reading the report

Run `/opt/ghostroute-traffic-opportunities/current/vps/opportunities.sh report` on
the analysis host. The JSON is anonymous by default. Only a trusted operator
may add `--private` to see exact candidate names. Keep the output private.
Use the normal release report for decisions.

1. Check `generatedAt`, `stale`, `polls`, `first`, `last` and `missing`.
   Times in the last two fields describing the interval are Unix milliseconds.
   A stale report exits with code 2. A failed read or check exits with code 1.
   Missing counts gaps up to the last stored poll, including a quarantined
   first slot. `quarantined` is part of that number.
   A full day needs 288 distinct verified polls, including quiet periods.
2. Read `observed` by volume. F counts flow bytes, H counts those with a
   qualified name and A counts the subset assigned to a client application.
   The three percentages are H/F, A/H and A/F. A zero denominator gives null.
   WAN and tunnel counters have separate scopes.
3. The four `reasons` add up to F − H. They describe a shared answer, rejected
   evidence, missing connection birth or no name at birth. `signals` can overlap.
   An absent A reply refers only to the exported DNS window. The router can
   retain other replies and publish a validated name through its registry.
   `priorOnlyBytes` found a single older name between ten and thirty minutes
   with no recent reply. It says nothing about TTL validity. `earlierStreamBytes`
   requires an earlier qualified name on the same client, channel, endpoint,
   transport, stream key and birth in this pair. Neither signal earns credit.
4. `probeScenarios` models hypothetical name recovery on two disjoint pools,
   selected full-egress UDP and TCP on the HTTPS port. Both require one
   identifiable stream with an observed birth. Neither proves a protocol,
   application or user action. The modeled shares are assumptions.
5. Review `top` by bytes, peak poll, recurrence and `hostBytes` confirmed by
   stream metadata. `withoutCandidate` removes only its retained unmatched
   bytes from F and H. `ifConfirmed` adds them only to A. These are sensitivity
   checks. Require independent evidence for dedicated use and explicit
   approval before changing a catalog. Shared infrastructure and background
   services have separate buckets. The report retains the largest 32 eligible
   names per poll and shows ten across the window. `unrankedBytes` accounts
   for the omitted tail and names that cannot be reviewed. The ranking is
   approximate when this value is positive.

6. `transport` groups unnamed bytes by TCP, UDP and other protocols.
   Its four reasons sum to each group's unnamed bytes. Older polls without
   this breakdown remain in the main totals. Use `transport.polls` for the
   sample size. A null breakdown means no compatible observations.

### Investigating missing UDP starts

`noStart` counts unnamed bytes without a witnessed start. It does not
count lost datagrams. `noNameAtStart` means a start was recorded without
a qualifying name. Separate these reasons before testing another DNS source.

1. Choose one retained export. Match its poll timestamps, row counts, total
   bytes and UDP bytes against verified polls. Never add overlapping exports.
2. In memory, rank UDP by client, peer and destination port. Compare direction,
   route and contributions from new events and counter deltas. A large
   download can be one long-running exchange. A shared subnet or port
   alone cannot identify the service.
3. Check earlier samples for the same stream key and start. A quiet interval
   can retain the start when the event handoff, kernel identity and counters
   remain consistent. An unverified handoff loses that proof. A returning
   endpoint alone cannot recover it. The [handoff tests](../../../tests/test-lan-flow-events.py)
   exercise both cases. Keep only aggregate findings outside the raw export.

### Mail and shared UDP estimates

`serviceHints` covers only verified polls collected since this diagnostic
was installed. Check its own `polls`, `first` and `last`. Earlier polls
remain in the main history. A null section means no compatible polls yet.
Each group reports bytes received, sent and combined. The service name
appears only in the private report when a mail estimate is present.

| Field | Observation | Interpretation |
|---|---|---|
| `mailRepeated` | TCP on the standard IMAPS port, with the exact service name resolving to that destination in at least two distinct seconds | Medium confidence in the service. This does not identify a mail client or a user action. |
| `mailSingle` | The same match in just one second | Weak evidence, shown separately for review. |
| `sharedUdp` | At least two distinct clients and addresses share one remote IPv4 address and dynamic UDP port during the same poll | Endpoint reuse only. The application remains unknown. |

The [rules](../lib/service-hints.mjs) require an unnamed single stream with
a verified start and no conflicting name metadata. For mail they use only
successful A replies with source times in the preceding ten minutes, excluding
the second in which the stream started. A competing name for that address
through the start vetoes the estimate. The replies can come from other
clients, so they cannot prove this device's DNS use. The lookback does not
establish TTL validity. UDP requires an unambiguous mapping of keys to
addresses within the group. No endpoint or client key survives the poll.

Treat all three groups as subsets of the existing unnamed totals. They may
overlap other diagnostics. Do not add them to F, H, A or a device counter.
Check the [regression cases](../tests/opportunities.test.mjs) and compare
the reported totals with and without matching answers before changing a rule.

### Following a primary day

The optional `evidence` block counts only polls with the new detail.
Missing detail stays unavailable on older polls. For TCP the replay keeps
a verified connection host in memory for the next adjacent poll. It
requires the same channel, client key and address, peer, port, stream key
and birth, a single connection, a clean IP-only successor within ten
minutes of birth and no contradictory observations. A duplicate, shared
name, gap, hint or conflicting answer prevents reuse. The replay never
chains a carried name. `tcpCarriedBytes` measures potential recovery.
It cannot increase the official named or application totals.

For full-tunnel UDP, `fullUdpHostBytes` and `fullUdpDnsBytes` count
already verified names. The remaining bytes split into no same-client
peer answer, answers outside the usable window, one candidate or conflicting
candidates. Only trusted A answers at or before birth within ten minutes
enter the candidate set. One candidate alone does not establish a name,
protocol or app. The replay retains only counts in this block.

Run [compare-day.py](../vps/compare-day.py) on the analysis host using
a private directory. Supply the start in Unix seconds, then the release
history, diagnostic export and previous report path. Write stdout to a
temporary file and atomically replace the report only on success. Run
at least once before the first receipt expires and once after the final
publication. The previous report recovers an expired receipt only while
all ten ledger totals, exact timestamp, versions and row count agree.
The opening receipt is excluded. Each hour uses twelve closing polls
relative to the start, including across midnight. `current` includes all
reconciled polls, `matched` and `previous` use the intersection with
the same time the day before. Check `expected`, actual polls and
`detailPolls` before comparing ratios. Moscow night covers starts from
midnight to before 06:00. A missing denominator returns null. A previous
day can include other experiments or a different traffic mix.

Check the router supervisor receipt, pressure stops and restored originals
separately. A fresh feed alone cannot certify a live experiment. Treat
any time after early rollback as ordinary traffic.

## Data path and operations

When the latest poll reaches the detail limit, the reader reconciles its
volume receipt against the separate aggregate in release history and defers
the comparison. Its last report keeps the original time. A complete successor
can resume immediately, skipping limited polls in the overlapping input.
A conflicting receipt is still an error. Check [observed flows](../../../docs/release-quality.md#observed-flows-and-verified-polls)
to distinguish an active feed from a delayed candidate report.

At local midnight the router can still report up to eight receipts from the
previous day. During the first hour, the worker requires an exact time and
row-count match in verified history for each older receipt. It replays only
current-day facts. Duplicate slots, bad totals, stale entries and unknown
proofs fail the check. The feed and release ledger remain independent.

```text
RAM → feed → release watcher → verified polls → Console
        │                          │
        └── read-only paired facts ─┴→ one-shot comparison → private CLI
```

The [timer](../vps/ghostroute-traffic-opportunities.timer) runs after the
five-minute feed. It adds no router requests. The [reader](../bin/traffic-opportunities.mjs)
reruns the production evidence checks, compares the exact timestamp, receipt,
versions and all ten byte totals, then keeps the first accepted view of each
poll. An overlapping export can fill a hole. Later DNS retention cannot
silently rewrite the first observation. The input pair is limited to 64 MiB.
If the same verified poll is later reclassified, the comparison excludes
that slot until expiry. It keeps only the receipt and measurement counters.
This never changes the primary history or credits a corrected name. New input
must still reconcile exactly. A missing receipt, changed measurement,
fingerprint mismatch or stale input stops publication. The last good file
remains available. After an interruption check the next fresh timestamp and
the gap count. Do not erase the file to hide gaps.

The isolated [runner](../vps/opportunities.sh) uses the active analyzer image
with no network, read-only inputs, a 0.35 CPU limit and a 448 MiB memory
limit with no extra swap. It yields below 1 GiB available memory or disk.
The sole writable mount is a private directory. Atomic replacement keeps
up to 24 hours and 288 polls in one file under 8 MiB after each successful
refresh. Candidate names stay in that file. Client identifiers, endpoint
addresses, raw queries and packet contents are excluded. Stopping refresh
leaves the last file on disk. Remove it when retiring the job.

**Installation and verification.** Run `./tests/run-traffic.sh --intelligence`
and the repository coverage checks. Stage the tested revision in
`/opt/ghostroute-traffic-opportunities/releases/<revision>`. Include
`bin/traffic-snapshot.mjs`, `bin/traffic-opportunities.mjs`,
`lib/opportunities.mjs`, `lib/service-hour.mjs`, `lib/service-hints.mjs` and the three opportunities files from `vps/`.
Add the running analyzer's read-only library tree after verifying its files
against the release manifest. Put its active revision in `source`. Keep
program files root-owned. Create `/var/lib/ghostroute-traffic-opportunities`
with mode 0700 owned by the analyzer user. Test `collect` and `report`
in isolation before pointing `current` at the staged directory and enabling
the matching timer. Verify the next scheduled service result and check that
the analyzer and Console remain healthy. A change to the active analyzer
requires revalidation and a fresh diagnostic history.

**Rollback.** Disable and stop only `ghostroute-traffic-opportunities.timer`,
wait for its service to exit and switch back to a compatible tested directory.
For removal, delete only this job's unit files, private output and program
directory. Reload systemd. The feed, release history, Console and router
remain independent.

<a id="ru"></a>

## Часовая диагностика сервисов

[Модуль на VPS](../lib/service-hour.mjs) разбирает уже проверенные пятиминутные
интервалы. Команда `report` добавляет приватный раздел `serviceHour`.
Основные показатели доменов и приложений, каталог, Console, маршрутизация
и журналы роутера остаются прежними.

- Каждый байт с именем попадает в одну группу. Высокая уверенность требует
  точного совпадения с узлом доставки обновлений и надёжного подтверждения
  имени. Средняя охватывает остальные совпадения для обновлений, облачные
  сервисы, общие CDN и служебные DNS-имена. `serviceDns` показывает объём
  соединений с такими именами. Запросы DNS в него не входят как отдельный
  источник трафика. Другие имена и байты без имени учитываются отдельно.
  По назначению узла нельзя доказать скачивание файла или запуск приложения.
- В UDP без имени у клиентов Full-VPS виден возможный владелец сети.
  Проверьте `catalogPolls`. Если каталог отсутствует или устарел, владелец
  неизвестен. `withoutClientDns` и `probePool` могут пересекаться. Вторая
  метрика показывает байты потоков с известным началом и ключом соединения.
  Фактический прирост от API она не измеряет.

Для запуска подготовьте отдельную версию с `closed` в `pilot/retired` без
`pilot/first`. В `pilot/service-hour` от имени администратора запишите начало
в секундах Unix из десяти цифр с остатком 60 при делении на 300. Перед сменой
`current` проверьте сбор в отдельном каталоге результатов. Учитываются
12 разных закрытий с допуском 30 секунд. Ещё 15 минут отведены на приём
запоздавших подтверждений этих же интервалов. В отчёте `first` и `end` указаны
в миллисекундах. Проверьте `complete` и сверьте суммы с журналом качества.
При карантине или истечении суток вклад интервала исключается. Для досрочной
остановки верните ссылку `current` на предыдущую проверенную версию. Сохраните
результаты для разбора.

## Как читать отчёт

[Проверка имён за пять часов или сутки](names-pilot.md#ru) описывает временный доступ и момент завершения оценок почты и UDP.

На сервере аналитики выполните
`/opt/ghostroute-traffic-opportunities/current/vps/opportunities.sh report`.
По умолчанию в JSON нет имён. Только оператору для закрытого разбора доступен
флаг `--private`. Не публикуйте такой вывод. Решение о выпуске принимают по
[отчёту качества](../../../docs/release-quality-ru.md).

1. Проверьте `generatedAt`, `stale`, `polls`, `first`, `last` и `missing`.
   Границы интервала указаны в миллисекундах Unix. Код 2 означает устаревшие
   данные, код 1 означает ошибку чтения или сверки. Поле `missing` включает
   `quarantined`, даже при исключении первого опроса. Для полных суток нужны 288 разных сверенных
   опросов, включая часы с малой нагрузкой.
2. В `observed` указаны доли по байтам. F — трафик потоков, H — его часть
   с подтверждённым именем, A — часть H с клиентским приложением.
   Доли равны H/F, A/H и A/F. При нулевом знаменателе выводится null.
   У счётчиков WAN и туннелей другие границы измерения.
3. Сумма четырёх причин в `reasons` равна F − H. Учитываются неоднозначный
   ответ, отклонённое свидетельство, отсутствие начала соединения и отсутствие
   имени при известном начале. Признаки в `signals` могут пересекаться.
   Отсутствие ответа A относится только к доступной выгрузке DNS.
   Роутер может сохранить другие ответы и передать подтверждённое имя
   через реестр соединений. В `priorOnlyBytes` попадает одно имя старше
   десяти минут и не старше тридцати при отсутствии свежего ответа.
   Срок действия этим не подтверждён. Для `earlierStreamBytes` требуется
   более раннее имя в той же паре файлов при совпадении клиента, канала,
   назначения, транспорта, ключа и времени начала. Признаки не меняют H и A.
4. В `probeScenarios` моделируется получение имён для двух групп на порту
   HTTPS. Первая группа — UDP с полной маршрутизацией через VPS, вторая —
   TCP. Требуется отдельный поток с известным началом. Доли выбраны для
   оценки возможного эффекта. Протокол, приложение и действия пользователя
   по порту не устанавливаются.
5. Смотрите объём, максимум за один опрос, повторяемость и байты с именем
   из соединения в `hostBytes`. Сценарий `withoutCandidate` вычитает из F
   и H только учтённые байты кандидата без приложения. Сценарий
   `ifConfirmed` прибавляет их только к A. Для изменения каталога нужны
   независимое подтверждение назначения узла и отдельное согласование.
   У общей инфраструктуры и фоновых служб свои категории. Сохраняются
   32 крупнейших имени каждого опроса. В итог попадают десять. Если
   `unrankedBytes` положителен, рейтинг приблизительный. Поле включает
   отброшенный хвост и имена, непригодные для проверки.

6. В `transport` показаны причины отсутствия имён отдельно для TCP, UDP
   и остальных протоколов. Их сумма равна объёму без имени в каждой группе.
   Старые опросы без разбивки входят только в общие итоги. Число опросов
   с разбивкой указано в `transport.polls`. При их отсутствии поле равно null.

### Как расследовать отсутствие начала UDP

`noStart` показывает объём без имени и подтверждённого начала соединения.
По нему нельзя судить о потере пакетов. В `noNameAtStart` начало известно,
но достоверного имени нет. Разделите эти две причины до проверки нового
источника DNS.

1. Возьмите одну сохранённую выгрузку. Сверьте время, число строк, общий
   объём и байты UDP для каждого опроса. Не суммируйте пересекающиеся выгрузки.
2. В памяти сгруппируйте UDP по клиенту, адресу и порту назначения. Сравните
   направление, маршрут и вклад новых событий и дельт счётчиков. Большой
   объём может приходиться на один длительный обмен данными. Совпадения
   подсети или порта недостаточно для определения сервиса.
3. Ищите в предыдущих наблюдениях тот же ключ потока и время старта.
   В интервале без новых байтов отметку можно сохранить, пока согласованы
   данные слушателя событий, идентификатор ядра и счётчики. При разрыве
   подтверждения возвращение того же адреса не восстанавливает отметку.
   Оба случая проверяют [тесты передачи событий](../../../tests/test-lan-flow-events.py).
   Вне исходной выгрузки сохраняйте только сводные результаты.

### Оценка почты и совпадений UDP

Раздел `serviceHints` охватывает только проверенные опросы с новой диагностикой.
Его границы указаны в `first` и `last`, число опросов — в `polls`.
Старые наблюдения остаются в основном журнале. Пока подходящих опросов нет,
раздел равен null. Для каждой группы указаны приём, передача и общий объём.
Название почтового сервиса видно только в закрытом отчёте при совпадении.

| Поле | Что наблюдаем | Как интерпретировать |
|---|---|---|
| `mailRepeated` | TCP на стандартном порту IMAPS, точное имя почтового сервиса указывало на адрес получателя в две разные секунды или чаще | Средняя уверенность в сервисе. Почтовую программу и действия человека установить нельзя. |
| `mailSingle` | Такое совпадение только в одну секунду | Слабое свидетельство, показывается отдельно. |
| `sharedUdp` | В одном опросе несколько клиентов с разными адресами связались с одним внешним IPv4 и одним динамическим портом UDP | Подтверждено общее назначение. Приложение неизвестно. |

[Правила](../lib/service-hints.mjs) требуют одиночного потока без имени,
с известным началом и без противоречивых признаков имени. Для почты
проверяются успешные ответы A с исходным временем за десять минут до
соединения. Секунда старта исключена. Другое имя для этого адреса в том же
окне вплоть до начала соединения отменяет оценку. Ответ может относиться
к другому клиенту. Он не подтверждает запрос данного устройства или срок
действия DNS. Для UDP требуется однозначное соответствие ключей и адресов
внутри группы. После опроса сохраняются только суммы по направлениям.

Все три группы входят в объём без имени и могут пересекаться с другими
диагностическими оценками. Не прибавляйте их к F, H, A и счётчикам устройств.
Перед изменениями запустите [регрессионные тесты](../tests/opportunities.test.mjs)
и сравните итоги с подходящими DNS-ответами и без них.

### Проверка суток в основном сборе

Блок `evidence` охватывает только интервалы с новой детализацией.
В старых интервалах она отсутствует. Для TCP анализатор сохраняет
подтверждённое имя в памяти до соседнего интервала. Должны совпасть
канал, ключ и адрес клиента, адрес и порт назначения, ключ потока и
момент начала. Нужны одно соединение и следующая запись только с IP
в пределах десяти минут от начала. Дубликат, разрыв, конфликт DNS,
неоднозначность или подсказка исключают перенос. Повторно переносить
имя нельзя. Поле `tcpCarriedBytes` показывает потенциальный выигрыш.
Официальные доли доменов и приложений от этого не меняются.

У UDP с полным выходом через VPS поля `fullUdpHostBytes` и
`fullUdpDnsBytes` показывают уже подтверждённые имена. Остаток делится
на четыре группы. Ответов для пары клиент и назначение нет, ответы вне
окна, есть один кандидат или есть конфликт. Для кандидатов берутся
проверенные ответы A за десять минут до начала потока, включая момент
старта. Один кандидат сам по себе не подтверждает домен, протокол или
приложение. В блоке сохраняются только счётчики.

Запускайте [compare-day.py](../vps/compare-day.py) на сервере аналитики.
Аргументы по порядку — начало в секундах Unix, файл истории качества,
файл диагностики и путь предыдущего отчёта. В закрытом каталоге запишите
вывод во временный файл и замените отчёт атомарно только после успеха.
Нужен запуск до вытеснения первой записи и после последней публикации.
При вытеснении результат сохраняется только при совпадении версии,
метки времени, числа строк и десяти сумм байтов с журналом. Начальная
запись закрывает предыдущее окно. За час учитываются двенадцать закрытий
относительно старта, в том числе через полночь. Поле `current` охватывает
все сверенные интервалы. В `matched` и `previous` попадают только общие
интервалы с теми же часами накануне. До сравнения долей проверьте
`expected`, число интервалов и `detailPolls`. Ночь выделена по началу
интервала с полуночи до 06:00 по Москве. Если знаменатель пуст, доля
равна null. Накануне могли идти другие замеры с другой нагрузкой.

По журналу роутера отдельно проверьте фактическую длительность, паузы и
возврат исходных файлов. Штатные данные после досрочного завершения
выделяйте отдельно.

## Работа и откат

При достижении лимита детализации считыватель сверяет подтверждение объёма
с отдельной сводкой в истории релизов. Сравнение откладывается, время
последнего отчёта сохраняется. Следующий полный опрос возобновляет анализ.
В перекрывающемся окне пропускаются опросы с ограниченной детализацией.
Противоречивое подтверждение остаётся ошибкой. Проверить работу сбора при
задержке анализа можно в [сводке объёма](../../../docs/release-quality-ru.md#наблюдаемые-потоки-и-полные-опросы).

При переходе через полночь остаётся до восьми подтверждений за предыдущий день.
В первый час VPS сверяет время и число строк каждого из них с проверенным
журналом. Повторно обрабатываются только факты новых суток. Дубликат интервала,
ошибка суммы, устаревшие данные или отсутствие подтверждения блокируют расчёт
диагностики. Основная публикация и журнал качества независимы.

После каждой пятиминутной выгрузки отдельное задание читает ту же пару
фактов и свидетельств и сверяет её с журналом качества. Дополнительных
обращений к роутеру нет. Проверяются точное время, квитанция, версии и
все десять сумм байтов. Сохраняется первый проверенный результат опроса.
Повторная выгрузка может заполнить пропуск. Предел пары составляет 64 МиБ.
При уточнении классификации ранее сверенного опроса диагностика исключает
этот интервал до его истечения. Остаются квитанция и измеренные счётчики.
Основная история сохраняется. Для новых данных обязательна точная сверка.
При изменении объёма, направлений, транспорта или версии, устаревании
или отсутствии квитанции остаётся прошлый файл. После сбоя проверьте
время публикации и число пропусков. Удалять историю для этого не нужно.

Задание использует образ работающего анализатора без сети и с доступом
к входам только для чтения. Ограничения составляют 0,35 ядра и 448 МиБ
без дополнительного swap. Для запуска нужно по 1 ГиБ доступной памяти
и свободного места. После успешного обновления в приватном файле остаётся
до 288 опросов за последние сутки. Размер меньше 8 МиБ. Сохраняются имена
кандидатов. Адреса, идентификаторы устройств, запросы и пакеты не записываются.

**Установка и проверка.** Выполните `./tests/run-traffic.sh --intelligence`
и проверки покрытия репозитория. Подготовьте каталог проверенной версии
по перечню выше. Сверьте библиотеки с манифестом активного анализатора,
запишите его ревизию в `source`. Код принадлежит администратору, отдельный
каталог результатов с правами 0700 — пользователю анализатора. Проверьте
`collect` и `report` изолированно. Переключите ссылку `current` и включите
таймер. Проверьте следующий запуск и состояние Console и анализатора.
При смене версии анализатора повторите проверку с чистой историей диагностики.

**Откат.** Отключите только `ghostroute-traffic-opportunities.timer`,
дождитесь выхода задания и верните совместимую версию. При полном удалении
уберите только его файлы systemd, код и приватный результат, затем обновите
конфигурацию systemd. После остановки последний файл остаётся на диске.
Основной сбор, история качества, Console и роутер работают независимо.
