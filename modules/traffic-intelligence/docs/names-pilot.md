# Traffic Intelligence · Optional five-hour or daily name comparison

[По-русски](#ru) · [Diagnostics](opportunities.md) · [Quality policy](../../../docs/release-quality.md)

The router records short-lived metadata. The private analysis worker on the VPS
compares that evidence with the same verified flow bytes. Console, production DNS,
routing and the production application catalog have no input from this experiment.

## Sampling schedule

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
connection start. The experiment credits only the birth interval. Replies must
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
   `NAMES_PILOT_PATTERN=cycle` for both runs. The five-hour default uses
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
