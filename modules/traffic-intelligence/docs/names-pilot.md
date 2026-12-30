# Traffic Intelligence · Optional five-hour or daily name comparison

[По-русски](#ru) · [Diagnostics](opportunities.md) · [Quality policy](../../../docs/release-quality.md)

The router records short-lived metadata. The private analysis worker on the VPS
compares that evidence with the same verified flow bytes. Console, production DNS,
routing and the production application catalog have no input from this experiment.

The [native primary day](../../traffic-observatory/docs/guarded-dns.md#native-primary-day)
is a separate, mutually exclusive production experiment. Its verified evidence
enters the ordinary feed. Compare its clock window with the preceding release
history, including unanswered starts and the largest flows. Compare matching
five-minute periods by bytes and split midnight to 06:00 local time from the
rest. Check primary reconciliation independently of the counts of full
captures, pressure checkpoints and three-poll cooldowns in the router log.
If rollback occurred, split the window at the last confirmed handoff. To end an
interrupted comparison, preserve its report and select a checked release
with `pilot/retired` containing `closed` and no `pilot/first`.
This keeps earlier service estimates closed without pulling a pilot batch.

[Суточная замена сборщика](../../traffic-observatory/docs/guarded-dns.md#нативный-сборщик-на-сутки)
работает отдельно от диагностических пилотов. Её результаты проверяют по
штатной истории выпуска с учётом времени, пропусков и состава трафика.
Сопоставляйте одинаковые пятиминутки по байтам, отдельно с полуночи
до 06:00 по местному времени и за остальное время. Полноту основного учёта
проверяйте отдельно от числа полных, частичных и пропущенных при паузе
наблюдений по журналу роутера. При откате разделите периоды по последней
подтверждённой передаче. При досрочном завершении сохраните отчёт и выберите проверенную сборку
с отметкой `closed` в `pilot/retired` без `pilot/first`. Сборка не читает
временные данные и сохраняет ограничение прежних оценок по сервисам.

## Traffic Intelligence 2.3 · Paired day

Select one pattern per run. Use `--paired`, `overlay(..., slots=288)`,
`pilot/slots` containing `288` and `pilot/pattern` containing `paired`. The
wrapper passes `NAMES_PILOT_PATTERN=paired`. Only `names-v4` is valid.
The other patterns below retain their original contracts.

| Window | Router RAM | VPS diagnostic worker |
| --- | --- | --- |
| Even, starting at zero | Native DNS only on a confirmed primary startup refusal | Check TTL, client, address and connection birth |
| Odd | TLS ClientHello on HTTPS or IMAPS within the existing listener | Check SNI, exact stream proof and DNS consistency |
| Every poll | Normal flow counters, resource readings and lease stability | Reconcile against release history and compare on the same bytes |

There are 144 opportunities per method. No optional QUIC or Clash reader runs in
this pattern. The primary scheduler, DNS, production catalog and Console stay
unchanged. Only a confirmed successful primary interval can bridge an unused DNS fallback.
A refusal to start, a resource stop, no need for fallback and a lost
receipt have different meanings. Compare `entryRamKiB`, `exitRamKiB` and the
peak process RSS separately. Zero means no reading. The native process peak
covers its lifetime. TLS runs in the existing listener, whose RSS includes
normal collection.

`comparison.all` contains baseline, DNS only, TLS only and combined results.
The last includes continued TCP streams. `comparison.withoutLargest` removes
the largest **traffic** poll from all four. Keep quiet hours in totals and
also compare busy periods. Each method sees different connections. These
are observed gains across the day, not projections to unobserved slots.

The worker reconstructs at most 1,024 anchors from the three available
handoffs. An anchor can cover two subsequent five-minute windows. It must
match the same channel, client, address pair, remote port, stream key and
birth. Missing or unstable leases, ambiguous evidence, changed ownership,
duplicates, gaps or a conflicting answer break the chain. The router sends
only the lease stability bit. The snapshot accepts static leases, relative
lifetimes and future Unix expiration times. The diagnostic report stores aggregate counts
without flow identifiers. `mailCandidateBytes` describes a port,
`mailConfirmedBytes` requires a name and `recurringPeerBytes` measures other
nonstandard TCP destinations recurring in adjacent windows. These views can
overlap evidence totals. Neither port nor recurrence identifies an application.

Before staging, inspect free space, remove only unused project build cache
by exact ID and preserve active releases, rollback images, databases and
history. The worker needs 1 GiB available memory and 1 GiB free disk.
Keep a 15% disk reserve for production promotion, with 20% preferred.
A temporary router launcher must wait for the preceding overlay to disappear,
verify boot, clock, service health, free memory, storage and baseline checksums,
then start before the chosen boundary or skip the run. On the VPS verify the
previous report and the new bounded export before switching the diagnostic
link. Retain the former link target for rollback. Require 288 verified polls,
no missing handoffs, adequate evidence in both phases, review of concentration
and successful release checks. No automatic promotion.

## Earlier sampling schedules

The supervisor repeats a 25-minute cycle. A short run has 60 five-minute
slots. A full day has 288 slots and ends after the DNS slot of the last cycle. Comparing each method with its own control reduces the effect of
changing load. Different methods still see different connections.

| Slot in cycle | Optional observation | Five hours | 24 hours |
| --- | --- | --- | --- |
| 1 and 4 | QUIC starts on Full-VPS leases, standard HTTPS destination | 24 slots | 115 slots |
| 2 and 5 | TLS starts on TCP, standard HTTPS destination | 24 slots | 115 slots |
| 3 | Native DNS on a confirmed refusal to start | 12 slots | 58 slots |
| All | Offline catalog replay on the VPS | One pinned revision | Same revision |

The primary DNS reader keeps its full 25-second window. The optional native
reader waits until second 29 for a fresh shell refusal or terminal Python
`start_memory` receipt from the same slot (no capture, no candidate, stop time
at most 26 seconds). It needs the exclusive production directory lock, unchanged
receipt, fresh primary poll and a measured pressure check. It starts before
second 31 and ends by second 293. A busy reader, partial capture or conflicting
receipt earns no extra observation. The peak RSS limit is 5 MiB. See the
[DNS runbook](../../traffic-observatory/docs/guarded-dns.md).

The TCP and UDP observer runs inside the existing flow reader. Netlink takes
priority. Only the optional socket requests a 64 KiB receive buffer. Kernel
drops invalidate the observation and a stop releases the parser buffers.
The name observer checks the lease at both ends, stream identity and
connection start. These earlier patterns credit only the birth interval. Replies must
precede or coincide with birth and still be valid under the observed TTL, capped
at ten minutes. A name from another device, a conflict or a provider range earns
no credit. Missing metadata and invisible names remain unknown. No packet archive
or temporary USB journal is needed.

## Operator procedure

1. Run the native DNS, TCP shadow, DNS, accounting and intelligence suites in
   `tests/run-traffic.sh`, the restricted-gate tests and both coverage gates.
   Build the native reader for the target Linux architecture from
   `dns-shadow.c` and `lan-dns-answers.c`. Verify the live baseline and available
   RAM, unchanged storage counters for errors, service health and no competing trial.
2. Stage the reviewed diagnostic modules alongside the active analyzer libraries
   and preserve its `source` revision. The network catalog updater accepts
   `--pilot` to refresh three public lists from a reviewed
   [V2Fly revision](https://github.com/v2fly/domain-list-community). Each file
   and the upstream MIT license must pass the pinned SHA-256 checks before
   publication. The existing daily updater can invoke this separately. Copy
   `pilot-catalog.json`, `networks.json` and `media.json` to the release's
   read-only `pilot/` directory. Freeze all three until the report closes.
   Reject stale inputs. No address or observed query is sent to a lookup API.
3. Pick the next ready five-minute evidence boundary (Unix seconds modulo 300
   equals 60). From the trusted control checkout use `names-pilot-policy.py` to
   overlay one literal command on the verified current policy. The router's
   `names-pilot` supervisor expects a private RAM directory, the native binary,
   both shadow helper files, a checked policy, a checksum manifest and a
   `start` line containing wall epoch, corresponding uptime, initial ext4 error
   count and original policy digest. Launch detached with no stdin. Verify
   `ready` and the bounded read via the restricted Console key before switching
   the diagnostic release. Record the start in `pilot/first`. Preserve the old
   aggregate report privately. Set the duration once before starting. Use
   `NAMES_PILOT_PATTERN=cycle` for both earlier patterns. The five-hour default uses
   `names-v2`. For one full day, call `overlay(..., slots=288)`, run the
   supervisor with `--day` and set `pilot/slots` to `288` in the staged VPS
   release. The wrapper passes `NAMES_PILOT_SLOTS=288` and requires
   `names-v3`. Changing duration requires a new start and a separate report.
   Sequential `names-v1` reports stay separate. Previously closed mail and
   shared UDP estimates stay closed. The ordinary opportunities timer and the feed stay enabled.
4. Read `/opt/ghostroute-traffic-opportunities/current/vps/opportunities.sh names`
   on the VPS. The command returns a private JSON report and exits 2 for a stale
   unfinished run. `verifiedMain` counts polls reconciled against all ten byte
   fields. `completedShadow` counts usable observations. Inspect `missingMain`,
   `missingShadow`, `byPhase`, resource peaks and `io` (whole-device sectors and
   write operations since start). `catalogOnly` measures gains at fixed names.
   `combinedGain` includes those bytes and apps on extra names exactly once.
   `tcpUnresolved` partitions unnamed TCP bytes by the first applicable
   reason (nonstandard port, invalid start, earlier start, unreliable stream,
   rejected name evidence, or eligible). The route, direction and maximum row
   are views of these same bytes. Only eligible starts in this slot can count.
   Media estimates and network owners can overlap and remain separate. A phase
   needs three completed polls with eligible flows and at least 10 MiB each.
   Coverage here does not replace the daily 45%, 80% and 36% release gates.
5. The next poll confirms each slot. A rolling three-slot file permits retry.
   The first polls of a day age out of the rolling report during finalization.
   The worker rechecks stored rows against the longer release-quality ledger.
   A missing, conflicting or unverified receipt prevents confirmation. Only
   paired polls may supply new observations. At the end of the selected
   duration capture stops. The next timer run at least 12 minutes
   later closes the report. Access expires at 15 minutes even if the worker fails.
   Confirm the overlay is gone and the original policy and helper hashes match.
   For an early stop create the private supervisor's `stop` marker. On a reboot
   the RAM overlays disappear. To roll back the VPS atomically restore the
   previous diagnostic release. Retain its existing catalog refresh hook.
   No automatic classification change follows the comparison.

<a id="ru"></a>

## Проверка распознавания за пять часов или сутки

Роутер хранит в RAM только данные для сопоставления. VPS проверяет их на тех
же потоках, которые попали в основную статистику. Console продолжает читать
рабочие сводки. Эксперимент не меняет DNS, маршруты и каталог приложений в проде.

### Traffic Intelligence 2.3 · Суточное сравнение DNS и TLS

Выберите `--paired`, передайте `slots=288` в `overlay`. На VPS задайте
`288` в `pilot/slots` и `paired` в `pilot/pattern`. Ожидается формат
`names-v4`. Старые протоколы сохраняют свои расписания.

| Окно | Что делает роутер | Что проверяет VPS |
| --- | --- | --- |
| Чётное, начиная с нуля | Нативный DNS после подтверждённого отказа основного процесса на старте | Клиента, адрес, срок ответа и начало потока |
| Нечётное | TLS ClientHello для HTTPS и IMAPS в текущем обработчике | Имя сервера, доказательство связи с потоком и конфликты DNS |
| Каждое | Передаёт счётчики, замеры ресурсов и признак стабильности аренды | Сверяет журнал качества и сравнивает варианты на одинаковом объёме |

У каждого метода по 144 возможности. Дополнительные QUIC и Clash отключены.
Штатные сборщики, DNS, каталог и Console остаются прежними. Если резерв не понадобился, для продолжения потока нужно подтверждение успешной работы основного DNS-сборщика. Различайте
отказ на старте, остановку по нагрузке, отсутствие необходимости в резерве
и пропуск данных. В `entryRamKiB` и `exitRamKiB` приходит доступная память,
ноль означает отсутствие замера. Пик RSS нативного процесса берётся за время
его жизни. Для TLS это память всего обработчика вместе с основным сбором.

В `comparison.all` сравниваются базовый вариант, DNS, TLS и оба источника
с продолжением TCP. В `comparison.withoutLargest` у всех четырёх вариантов
исключён интервал с наибольшим объёмом трафика. Учитывайте ночные часы в
общем объёме и отдельно проверяйте активные периоды. У методов разные окна.
Оценка показывает фактический прирост без экстраполяции.

На VPS из трёх последних подтверждений в памяти восстанавливается до 1 024
привязок. Имя можно использовать в двух следующих пятиминутных окнах при
совпадении канала, клиента, адресов, порта назначения, ключа и времени
начала TCP-соединения. При смене аренды, неопределённости, конфликте,
дубликате или разрыве перенос прекращается. О списке аренд передаётся
только признак стабильности. Учитываются бессрочная аренда, оставшаяся
длительность и абсолютное время окончания аренды. В отчёте сохраняются агрегаты.
`mailCandidateBytes` отражает назначения по порту, `mailConfirmedBytes`
требует имени. `recurringPeerBytes` показывает объём других нестандартных
TCP-направлений, повторяющихся в соседних окнах. Эти величины могут
пересекаться с другими срезами. Порт и повторяемость не определяют приложение.

Перед установкой проверьте свободное место. По точным идентификаторам
удаляйте только ненужный кэш сборки проекта. Сохраните рабочие образы,
откат, базы и историю. Для диагностики нужны 1 ГиБ доступной памяти и
1 ГиБ свободного места. Для основного выпуска оставьте 15% диска, желательно
20%. Перед отложенным стартом дождитесь снятия прежних временных привязок.
Проверьте загрузку системы, часы, службы, память, диск и хеши исходных
файлов. При опоздании пропустите запуск. До переключения диагностической
ссылки проверьте предыдущий отчёт и ограниченное чтение нового экспорта.
Оставьте прежний каталог для отката. Для оценки нужны 288 сверенных
интервалов без потери подтверждений, достаточная нагрузка в обеих группах,
проверка вклада крупных интервалов и критериев качества. Решение о выпуске
принимает оператор.

### Прежние расписания

За пять часов проходят 12 циклов по 25 минут. В сутки входят 57 полных циклов
и первые три интервала следующего. Из 288 пятиминуток 115 отведены под QUIC,
115 под TLS и 58 под резервный DNS. Каждый способ сравнивается с основным учётом на
тех же соединениях. У разных способов наборы соединений различаются.

- В первом и четвёртом интервалах проверяются начала QUIC у клиентов Full-VPS,
  во втором и пятом — TLS поверх TCP. Оба способа учитывают стандартный
  порт HTTPS. Основной учёт имеет приоритет. Для дополнительного сокета
  запрашивается буфер приёма 64 КиБ. При потере пакетов наблюдение отклоняется,
  при остановке освобождаются буферы разбора.
- В третьем интервале нативный DNS-сборщик ждёт до 29-й секунды. Основной
  сборщик сохраняет все 25 секунд на запуск. Нужен свежий отказ оболочки
  или итоговый отказ Python `start_memory` не позднее 26-й секунды, без начала
  захвата и промежуточного результата. После получения блокировки сборщик
  сверяет подтверждение, основной опрос и нагрузку. Захват начинается до
  31-й секунды и заканчивается к 293-й. Предел пикового RSS составляет 5 МиБ.
- Домены связываются с конкретным устройством и началом соединения. Для DNS
  учитываются срок ответа и действующая аренда. Прирост считается только
  в интервале начала потока. На границе интервалов это даёт консервативную оценку.
- На VPS фиксируются одна проверенная версия списков V2Fly с лицензией MIT,
  таблица сетей и диапазоны медиасервисов. Списки обновляются отдельно от
  анализа. История запросов и адреса клиентов остаются внутри системы.

Перед запуском выполните проверки из раздела выше. Проверьте согласованность
времени, права на RAM-каталог, контрольные суммы и штатные службы. После
сигнала `ready` проверьте временную команду штатным служебным ключом и
переключите только диагностическую версию. Предыдущий отчёт сохраните локально
на VPS. Для обоих вариантов нужен режим `NAMES_PILOT_PATTERN=cycle`. По умолчанию
пять часов используют `names-v2`. Для суток передайте `slots=288` в `overlay`,
запустите наблюдатель с `--day` и запишите `288` в `pilot/slots` подготовленной
версии на VPS. Для этого запуска принимается только `names-v3`. Смена длины
требует нового времени старта и отдельного отчёта. Общие таймеры
продолжают работать. Старая последовательная проверка и завершённые оценки
почты и общих UDP-адресов сохраняются отдельно.

Закрытый отчёт доступен через
`/opt/ghostroute-traffic-opportunities/current/vps/opportunities.sh names`.
В нём `verifiedMain` показывает сверенные основные интервалы из 60 или 288,
`completedShadow` — завершённые дополнительные замеры. Проверьте причины
пропусков, нагрузку, показатели диска целиком и разницу по каждому способу.
В `tcpUnresolved` каждый байт TCP без имени попадает в одну группу по первой
подходящей причине. Проверяются порт, время начала, принадлежность потока и
противоречия в именах. Остаток пригоден для проверки. Срезы по направлению
и маршруту и размер крупнейшей записи не прибавляются к сумме групп.
`catalogOnly` учитывает прирост на ранее известных именах. `combinedGain`
включает этот прирост и новые приложения без повторного счёта. Оценки по
медиасетям и инфраструктуре вынесены отдельно. При малом объёме или пропусках
вывод о качестве ограничен. Порог допуска за сутки сохраняется.

Первые опросы за сутки к моменту закрытия уже выходят из скользящего окна.
VPS повторно проверяет сохранённые результаты по журналу качества, включая
версию, время, число фактов и десять объёмов. При расхождении подтверждение
невозможно. Новые результаты берутся только из парных измерений.

Отчёт закрывается после последней сверки. Через 15 минут после окончания
доступ прекращается. Для досрочной остановки создайте файл `stop` в закрытом
каталоге пилота. Убедитесь, что исходные файлы и политика снова доступны
с прежними контрольными суммами. Для отката на VPS верните прежнюю ссылку
диагностики и сохраните её штатное обновление справочников. Публикация новых
правил в проде требует отдельного решения оператора.
