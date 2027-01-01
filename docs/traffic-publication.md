# Traffic Intelligence · publication and recovery

[Русский](#ru) · [Plan](traffic-intelligence-production-plan.md) · [Criteria](release-quality.md) · [ADR](adr/0013-release-quality.md)

[System map](architecture.md#system-map) · [Modules](../modules/README.md) · [Collector runbook](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence)

![Independent publication and serialized accounting on the VPS](assets/diagrams/traffic-publication.png)

## Two clocks

The router already publishes bounded RAM observations. Every five minutes, one minute after the nominal poll, a short-lived VPS service reads the LAN batch, DNS evidence and sampler status through the existing restricted account. It checks status before and after the read. The trusted `traffic-facts --json today --with-evidence` parser uses this private input, the same origin cutoff and the same midnight handoff. The reader retains nine whole poll groups plus the preceding hour in the first hour of the Moscow day. The full RAM source files still cross the management link. Filtering on the VPS saves parsing and storage. Monitor this transfer separately from user activity.

The [timer](../modules/traffic-intelligence/vps/ghostroute-traffic-feed.timer) starts at minutes 02, 07, …, 57. The [publisher](../modules/traffic-intelligence/vps/fresh-pair.py) checks matching windows, sample counts and time. It keeps two pairs in a dedicated directory and never refreshes an old measurement by changing its timestamp. A damaged or changing batch leaves the previous good result available with its original age. The read-only, network-isolated watcher checks every minute. It validates **all nine** receipts for admission and publishes quality, types and recent client evidence. Capture, processing and displayed observation time are distinct. A timer tick cannot guarantee freshness when data is missing.

At the detail limit the reader passes a separate aggregate receipt to the
watcher. The receipt covers the retained bytes and a measured tail only when
the input was complete. This keeps [observed volume](release-quality.md#observed-flows-and-verified-polls)
available without manufacturing a complete poll or changing SQLite counters.

The full collector reads additional sources, owns SQLite writes and updates historical totals independently. A later client total on a completed accounting window can differ from a rolling LAN window. Compare timestamps, directions and populations before comparing percentages. WAN counters, application bytes and observed LAN bytes can overlap.

### One health read per full pass

The VPS collector runs `traffic-summary` once and requests
`router-health-report --json --health-only` separately. Health still checks
current state and capacity. It skips the nested legacy `traffic-report` scan
of router logs. A validated summary for today from this pass becomes a
`traffic_summary_ref` only if it precedes the health timestamp by at most
ten minutes on the same Moscow date. Otherwise the reference is `null`.
A missing reference means no comparable summary. Health remains available.
The [operator check](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence)
distinguishes avoided scans from measured physical USB reads.

### Reading the timestamps

Suppose a full pass starts at 10:00. At the default 15-minute interval the
[queue](../modules/ghostroute-console/app/scripts/lib/collector-queue.mjs)
counts a successful pass toward the interval and allows at least three
minutes of rest. These are the earliest possible starts with an empty queue.

| Outcome | Earliest next full start | Reason |
|---|---|---|
| Success at 10:06 | 10:15 | Nine minutes remain in the interval. |
| Success at 10:14 | 10:17 | The minimum rest applies. |
| Failure at 10:06 | 10:21 | A failed or skipped run waits a full interval. |
| Finish at 10:16 | 10:31 | A run lasting at least the interval gets a full rest. |

A recent observation at 10:12 can appear before the full pass finishes.
Check the observation timestamp first, then the [last completed import](../modules/ghostroute-console/docs/operator-runbook.md#when-dashboard-totals-change).
If only the former moves, inspect the queue. If only history advances, check
the timer, reader, matching pair and watcher status. A page refresh alone runs neither job.

```mermaid
flowchart LR
  R[Router RAM] -->|bounded inputs| F[Five-minute VPS reader]
  R --> C[Full collection]
  F --> V{Stable pair}
  V -->|yes| W[Isolated watcher]
  V -->|no| K[Keep prior timestamp]
  W --> Q[Latest + private quality history]
  Q --> UI[Console]
  Q --> CLI
  C --> D[(SQLite)]
  D --> T[TI client totals]
  T --> UI
  USB[Existing router storage] -. no new flow journal .- R
```

## Evidence and comparisons

![Domain proof, application mapping, grouping and release flow](assets/diagrams/traffic-attribution.png)

### Worked example

For one fixed window suppose all nine polls reconcile. Of **1,000 MB** of
eligible measured flows, **600 MB** have a verified name and **480 MB** can
be mapped to an approved application. All three ratios below are byte-weighted.

| Question | Calculation | Result |
|---|---|---|
| How much flow traffic has a verified domain? | 600 / 1,000 | **60%** |
| How much named traffic maps to an application? | 480 / 600 | **80%** |
| How much flow traffic maps to an application? | 480 / 1,000 | **48%** |

The 120 MB with a name but no application and the 400 MB without a name
account for the remaining 520 MB. A type estimate such as video does not
promote either group. A zero or missing denominator makes the ratio unavailable. The [release
criteria](release-quality.md) apply before rounding. WAN and device counters
have their own scope and cannot replace the flow denominator.

```mermaid
flowchart TD
  F[All eligible flow deltas] --> D{Verified DNS or stream proof}
  D -->|yes| H[Named bytes]
  D -->|no| U[Unidentified bytes]
  H --> A{Approved catalog}
  A --> P[Application]
  A --> B[Shared infrastructure / background / gap]
  F --> E[Independent type estimates]
  F --> G[Group by client and application]
  G --> S[Calculate totals before sorting]
  S --> Page[Page for Console]
  H --> Q[Release Quality]
  P --> Q
  Q --> Alerts[In-app warnings and CLI]
```

A name can describe infrastructure shared by many applications. A sustained two-way UDP stream is consistent with several activities. Neither observation proves a specific app. Review [the private 72-hour report](../modules/traffic-intelligence/README.md#private-catalog-review) for recurrence, TCP/UDP, unassignable stream bytes and the largest identifiable transfer. `maxGainPoints` is an upper bound if every remaining catalog gap could be mapped correctly. Removing a transfer also removes its named and application bytes from denominators and numerators. Missing raw hours stay missing. Do not retain additional raw data to raise coverage. Compare candidates on identical inputs and obtain separate approval for **every** catalog change.

### Client activity after publication

Each full accounting pass publishes `profile_activity` for today, week
and month alongside the client windows. The event horizon is the shortest
of the selected period, raw retention and 48 hours. A profile identity,
the original event ID and a verified proxy connection are required.
Shared relay events stay unassigned. A client page reads the prepared
snapshot and indexed destination buckets. The five-minute release signal
can therefore be fresher than the app list. Verify an active profile on
both screens after the first full pass. Rolling back the Console image
leaves the extra snapshot and index harmless to the previous reader.

## Daily checks

The private five-minute row includes the verified flag and source row count. The midnight verifier needs both. A missing receipt can be recovered only from a new verified poll with the exact same timestamp and every byte field equal. This preserves the original revision. No evidence is synthesized from a clock slot.

- The watcher records verified five-minute intervals for seven days. The detailed archive keeps the first result of each quarter hour, up to 672 files. Compact daily counts serve 14, 30 and 90 days. Never sum overlapping reports.
- From 01:40 until 04:00 MSK, after a full run releases both locks, [the verifier](../modules/traffic-intelligence/lib/accounting/midnight-proof.mjs) compares six polls before midnight and twelve after against indexed, read-only SQLite. Require matching timestamps, rows and both directions with 30 seconds of scheduling tolerance. Check `dayMsk` and `status` in the private `traffic-midnight.json`. A partial result retries on the next full run in that window. Missing history produces no file. The check needs no operator computer.
- Rolling expiry remains part of each full pass. In compact mode the first eligible pass from 04:15 until 05:30 MSK attempts a WAL checkpoint and, for compatible databases, incremental reclamation. A busy reader defers completion. No forced database rewrite. See [retention](maintenance-and-retention.md).

## Installation and rollback

```mermaid
flowchart LR
  Tests[Offline and seeded browser tests] --> Match[Pin reader digests]
  Match --> Feed[Publish one private pair]
  Feed --> Timer[Enable timer]
  Timer --> TI[Verify and activate TI]
  TI --> GUI[Scoped Console build]
  GUI --> Check[Verify live parity, performance and browsers]
  Check -->|failed| Restore[Restore compatible modules]
  Restore --> Verify[Verify a newer pair and preserved history]
```

Use the [module playbook](traffic-types.md#operations) on the trusted checkout. Verify `systemctl status ghostroute-traffic-feed.timer`, `systemctl show ghostroute-traffic-feed.service -p Result` and the [CLI](release-quality.md). The publisher is limited to 0.5 CPU, 768 MiB, no swap and 150 seconds. The analyzer retains its own 0.5 CPU, 1,152 MiB, no swap, 384 MiB pair and 45-second processing bounds. Confirm new stamps during a full rebuild, compare common slots and monitor the first index build, free disk and subsequent steady-state runs.

Restore the scoped UI and previous compatible analyzer independently. Confirm the previous analyzer can read the preserved history. A legacy reader with a 2 MiB limit cannot load larger state. Use a compatible recovery build in that case. Stop the new timer only after its consumer has been rolled back. Wait for a **newer** full pair before accepting recovery. Never truncate history or reset SQLite to make an older build start.

<a id="ru"></a>
## Публикация и восстановление

[План](traffic-intelligence-production-plan-ru.md) · [Критерии](release-quality-ru.md) · [Решение](adr/0013-release-quality.md)

[Карта системы](architecture.md#карта-системы) · [Модули](../modules/README.md) · [Расписание](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence)

### Два независимых цикла

![На VPS свежие наблюдения и качество публикуются каждые пять минут при наличии данных. Полный сбор обновляет историю в SQLite отдельно.](assets/diagrams/traffic-publication-ru.png)

**Пятиминутный цикл.** В минуты 02, 07, …, 57 [таймер](../modules/traffic-intelligence/vps/ghostroute-traffic-feed.timer) запускает на VPS [чтение](../modules/traffic-intelligence/vps/fresh-pair.py) готовых потоков и DNS из RAM роутера через штатную ограниченную учётную запись. Статус до и после чтения должен совпасть. Файлы из RAM передаются целиком. Отдельно следите за объёмом служебной передачи. На VPS остаются девять целых групп, а в первый час московских суток также последний час предыдущего дня. Штатный `traffic-facts --json today --with-evidence` применяет ту же границу начала учёта. Публикация требует совпадения времени, границ и числа записей последнего опроса. Хранятся две пары.

Если выходная выборка достигла лимита, считыватель передаёт анализатору
отдельное подтверждение объёма. Для него требуются целый вход, сохранённые
строки и измеренный остаток. Так сохраняется [наблюдаемый объём](release-quality-ru.md#наблюдаемые-потоки-и-полные-опросы).
Счётчики SQLite не меняются. Опрос остаётся неполным для оценки релиза.

Раз в минуту изолированный анализатор без доступа к сети проверяет новую пару. Для допуска нужны подтверждения **всех девяти** опросов. При сбое видны предыдущие данные с исходным временем. Проверяйте возраст наблюдения отдельно от времени обработки. Таймер не гарантирует свежих измерений при пропуске опроса.

**Полный цикл.** Один процесс обновляет SQLite, клиентские итоги и историю
с дополнительными источниками. Сопоставляйте одинаковые интервалы,
направления и состав клиентов. WAN, наблюдения LAN и байты приложений могут пересекаться.

### Одна проверка состояния за полный цикл

Сборщик на VPS один раз получает `traffic-summary` и отдельно запускает
`router-health-report --json --health-only`. Проверки состояния и запаса
ресурсов продолжаются. Вложенное чтение журналов через `traffic-report`
пропускается. В `traffic_summary_ref` попадает ссылка на проверенную сводку
за сегодня из того же цикла. На момент проверки ей должно быть от нуля
до десяти минут, обе отметки должны относиться к одним московским суткам.
При отсутствии подходящей сводки ссылка равна `null`, состояние остаётся
доступным. Как [измерить физическое чтение USB](../modules/ghostroute-console/docs/operator-runbook.md#collection-cadence),
описано в инструкции оператора.

### Как читать время

Допустим, полный сбор начался в 10:00. При штатном интервале 15 минут
[очередь](../modules/ghostroute-console/app/scripts/lib/collector-queue.mjs)
учитывает время успешной работы и оставляет минимум три минуты отдыха.
Если в очереди есть другие задания, старт может сдвинуться ещё позже.

| Завершение | Следующий старт не раньше | Почему |
|---|---|---|
| Успех в 10:06 | 10:15 | До конца интервала осталось девять минут. |
| Успех в 10:14 | 10:17 | Действует минимальная пауза. |
| Ошибка в 10:06 | 10:21 | После ошибки или пропуска нужен полный интервал отдыха. |
| Завершение в 10:16 | 10:31 | Задание заняло весь интервал или больше. |

Наблюдение за 10:12 может появиться до окончания полного сбора.
Сравните время наблюдения и [последнего завершённого импорта](../modules/ghostroute-console/docs/operator-runbook.md#when-dashboard-totals-change).
Если меняется только первое, проверьте очередь. Если обновляется только история,
проверьте таймер, процесс чтения, согласованность пары и состояние анализатора.
Обновление страницы не запускает ни одно из заданий.

### Пример расчёта

![Отдельные проверки подтверждают домен и приложение. Оценка типа трафика учитывается независимо.](assets/diagrams/traffic-attribution-ru.png)

Пусть за один период сверены все девять опросов. Из **1 000 МБ** измеренных
потоков у **600 МБ** подтверждено имя, а **480 МБ** удалось связать
с приложением по утверждённому каталогу. Доли считаются по байтам.

| Вопрос | Расчёт | Доля |
|---|---|---|
| У какой доли байтов в потоках подтверждён домен? | 600 / 1 000 | **60%** |
| У какой части трафика с доменом известно приложение? | 480 / 600 | **80%** |
| Для какой доли всех измеренных байтов известно приложение? | 480 / 1 000 | **48%** |

Остаются 120 МБ с доменом без приложения и 400 МБ без имени. Например, имя
общей CDN может относиться к разным сервисам. Похожий на видео UDP-поток
даёт гипотезу о типе трафика, но не подтверждает приложение. Если знаменатель
равен нулю или неизвестен, доля недоступна. [Критерии выпуска](release-quality-ru.md)
применяются до округления. Объём WAN и счётчики устройств имеют другие
границы измерения. Подставлять их вместо 1 000 МБ из примера нельзя.

**Каталог.** [Закрытый отчёт за 72 часа](../modules/traffic-intelligence/README.md#private-catalog-review) показывает повторяемость, TCP и UDP, байты без признаков отдельного потока и результат без крупнейшей идентифицируемой передачи. В пересчёте исключаются её байты из числителей и знаменателей. `maxGainPoints` — предельный прирост в процентных пунктах при безошибочной разметке всех пробелов. Пропущенные часы не восстанавливаются оценками. Срок хранения исходных данных остаётся прежним. Кандидаты сравниваются на одних фактах. Для каждого изменения каталога требуется отдельное решение оператора.

### Карточки после публикации

При каждом полном пересчёте модуль учёта публикует `profile_activity`
за день, неделю и месяц вместе со сводками клиентов. Детализация ограничена
выбранным периодом, сроком хранения исходных записей и 48 часами. Нужны
подтверждённое соединение, исходный идентификатор события и ключ профиля.
События общего ретранслятора без владельца остаются без привязки.
Карточка читает готовую сводку и индексированные интервалы назначений.
Поэтому пятиминутный сигнал качества может быть свежее списка приложений.
После первого полного цикла проверьте активный профиль на обоих экранах.
При возврате предыдущего образа Console старая версия пропускает
дополнительную сводку и индекс.

### Ежедневные проверки

**Хранение и сверка.** Пятиминутные наблюдения хранятся семь дней. Архив сохраняет первый подробный отчёт каждой четверти часа, до 672 файлов. Для 14, 30 и 90 дней используются суточные суммы. Пересекающиеся окна не суммируются.

Для ночной сверки в закрытой строке опроса сохраняются признак проверки и число исходных записей. Восстановить пропущенные поля можно по подтверждённому повторному опросу при точном совпадении времени и всех счётчиков байтов. Исходная версия сохраняется. Само попадание в интервал не подтверждает данные.

С 01:40 до 04:00 МСК после полного сбора и освобождения обеих блокировок [проверка](../modules/traffic-intelligence/lib/accounting/midnight-proof.mjs) сверяет шесть опросов до полуночи и двенадцать после с SQLite только для чтения. Должны совпасть время, число строк и байты по направлениям. Допуск расписания составляет 30 секунд. Проверяйте `dayMsk` и `status` в закрытом `traffic-midnight.json`. При неполном результате следующий полный цикл повторяет сверку в этом окне. Без истории анализатора файл не создаётся. Компьютер оператора для этого не нужен.

Каждый полный проход удаляет истёкшие копии. В компактном режиме с 04:15 до 05:30 МСК выполняется контрольная точка WAL и, при поддержке базой, постепенное освобождение страниц. Занятый читатель откладывает обслуживание. Принудительной перезаписи базы нет. См. [правила хранения](maintenance-and-retention.md).

### Установка и откат

После локальных тестов и проверок интерфейса используйте [модульную установку](traffic-types.md#operations). Проверьте контрольные суммы штатного обработчика, первую пару, `systemctl status ghostroute-traffic-feed.timer`, `systemctl show ghostroute-traffic-feed.service -p Result` и [CLI](release-quality-ru.md). Лимиты чтения на VPS — 0,5 ядра, 768 МиБ, 150 секунд. Анализатору доступны 0,5 ядра, 1 152 МиБ, 384 МиБ на пару и 45 секунд на обработку. Оба процесса работают без swap. Проверьте новые публикации во время полного пересчёта, общие интервалы, место при первом создании индексов и последующие циклы.

При сбое верните совместимые версии интерфейса и анализатора независимо. Для истории свыше 2 МиБ старому обработчику нужна совместимая сборка восстановления. Останавливайте таймер только после возврата потребителя. Дождитесь более свежей полной пары. Сохраните историю и базу.
