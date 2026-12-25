# Mobile accounting and isolated sampler diagnostics

## Before starting

Check the ext4 error count and the last error time on the volume behind
`/opt` before and after the control hour. With any recorded filesystem error,
hold **both** USB trials and any installation on that volume. Keep the
scheduled services running. Read device counters from sysfs without creating
a checkpoint. A stable error count and a writable mount do not prove integrity.
Follow the [offline recovery procedure](../../recovery-verification/docs/usb-replacement.md#active-filesystem-errors)
in a separately approved maintenance window. Resume trials only after
checking the repaired or replacement volume and channel health.

## Comparing one-hour runs

Schedule the control and each change separately, outside certificate renewal
and other service maintenance. Record the device, boot, process owners, log
cursors and existing gaps before each run. Keep the two readers on their
usual schedules. Require twelve fresh receipts for the reader under test and
reconcile all twelve traffic intervals by row count and bytes in each
direction with Traffic Intelligence. Compare physical operations and bytes
for similar workloads. A faster parser alone cannot establish USB savings.

If a service restarts or the trial stops early, keep the full hour for
diagnosis only. A disk sampler can keep running after the code reverts.
Record the failing check and time in RAM, verify the original files and
wait for the sampler to finish. Check two fresh polls after recovery,
including an authenticated anyT request. Confirm that SQLite and JSONL
agree and all unexpired events remain. Preserve existing gaps in a new
baseline. Any added, missing or duplicated gap requires investigation.

## Mobile accounting

On an approved pilot, create `/tmp/ghostroute-mobile-accounting` with owner
root and mode `0700` and add an empty root-owned `enabled` file with mode
`0600`. The marker expires one hour after its modification time. A future
timestamp disables the pilot. The normal five-minute
job uses the cursor when Entware Python is available, at least 128 MiB of
RAM is available and swap is disabled. The Linux reader is limited to 48 MiB
of virtual address space. The cursor and its temporary replacement are each
limited to 64 KiB, with up to 4,096 cached addresses. Keep the directory
private because the cursor includes observed client IPs.

The cursor represents today's addresses in the current log. A warm refresh
checks the file identity, metadata and bounded prefix and boundary hashes.
Cold start, date change, rotation, truncation and detected rewriters trigger
a scan of the current file. This assumes the service appends between rotations.
An in-place rewrite with growth that also preserves both checked ranges can
escape detection. The reader reevaluates any unterminated final record after
the next append. Each refresh supplies the full address set to the existing
accounting rules, including after a firewall rebuild. Concurrent cursor
refreshes share a kernel lock. An interrupted write leaves the previous
cursor usable. Missing, invalid or oversized state and files use the cold
scan or the legacy streaming scan as applicable.

After a successful cursor scan, `last-refresh` in the same RAM directory
holds one line with four space-separated integers. They give the completion
time in Unix seconds, whether the reader reused the cursor (1 or 0), the log
size at the start of the scan and the number of bytes parsed. A warm scan
can parse zero bytes when the log is quiet. A partial final line counts
again when reread. These are logical bytes. Anchor reads and physical USB
I/O are measured separately.

Check the timestamp against each scheduled poll before the next refresh
replaces the receipt. An old cursor or receipt can survive a fallback.
Count missing or stale receipts as unverified. Failure to publish a receipt
does not interrupt accounting. Check the rules and counters independently.

The full scan resumes on the first poll after expiry. Remove `enabled` to
resume it early. Stop or wait for
an active refresh before removing its directory. The opt-in and cursor are
lost on reboot. Run the synthetic replay with
`python3 -B modules/traffic-observatory/tests/test_mobile_reality_accounting.py`.

## Isolated sampler

For an approved timing sample, create `/tmp/ghostroute-isolated-timing` with
owner root and mode `0700`, then create an empty root-owned `enabled`
file with mode `0600`. Timing runs only while the marker is less than one
hour old at poll start. It rejects future timestamps. After a scheduled
poll finishes, read the private
`last-poll.json` there. It contains the UTC completion timestamp, fixed
stage names, elapsed and process CPU time in microseconds, and an error flag.
A poll that raises an exception reports a failure and includes the time
since its last completed stage. The child process CPU is outside
the process CPU clock. The elapsed time includes child waits and storage
waits. Compare several successful polls before using a stage as evidence of
an I/O bottleneck. A poll killed before publication may leave the preceding
result. Each publication replaces the prior result. Remove `enabled` to stop
collection and remove the result when done. The diagnostic uses no USB
output. Keep durable SQLite, JSONL and checksum verification in service
throughout the measurement.

During export, `export_check` measures comparison with an existing file,
`export_stream` covers creation and streaming of the new file,
`export_sync` covers flush, fsync and close, and `export_replace` measures
atomic replacement. A matching file skips the write stages. The final
`export` value covers only the remaining work. Sum the recorded stages
for total export time. An interrupted stage contributes to the error time.

SQLite updates the existing channel state row in place on conflict.
Every sample, including one with unchanged counters, advances the durable
timestamp used to identify the next interval. This keeps the same boundary
after a restart. Compare physical writes over matched windows before
estimating any change in USB load.

The local SQLite trace in `tests/test_isolated_channel_snapshot.py` counts
one commit for three new gaps and zero on the unchanged repeat. The previous
path used four and one respectively, including an empty retention transaction.
Counter samples and their availability changes share one transaction. Channel D
commits each log with its cursor and records availability with the last log.
The candidate deletes expired intervals in the counter transaction.
`interval_expiry` measures this first pass. The commit is timed under
`ingest`. A fixture with counters and expiring intervals now needs one
commit instead of two. Gap history and file cursors remain available for
deduplication and log resumption. After D, `retention` checks all three
tables again at the actual export boundary, including late imports.
A failed first delete rolls back before the counter checkpoint. A repeat
failure stops publication. The trace measures SQLite commits. Use device
counters for physical writes. Quiet exports still compare all retained
events against JSONL to detect corruption or an interrupted publication.

# Учёт мобильных клиентов и диагностика изолированного сборщика

## Перед запуском

До и после контрольного часа проверьте число ошибок ext4 и время последней
ошибки на томе с `/opt`. При ненулевом счётчике отложите оба опыта и установку
файлов на этот том. Сохраните работу штатных служб. Счётчики устройства
можно прочитать через sysfs без записи контрольной точки. Доступность записи
и неизменный счётчик ошибок не подтверждают целостность тома. Согласуйте
отдельное время обслуживания и выполните [проверку отключённого тома](../../recovery-verification/docs/usb-replacement.md#active-filesystem-errors).
Перед возобновлением опытов проверьте восстановленный или новый том и каналы.

## Сравнение часовых замеров

Выделите отдельный час для контроля и каждого изменения вне обновления
сертификатов и обслуживания служб. Перед каждым запуском зафиксируйте
устройство, загрузку роутера, экземпляры процессов, курсоры журналов и
существующие разрывы. Сохраните штатные расписания обоих сборщиков.
Проверьте 12 свежих результатов тестируемого сборщика. По каждому из
12 интервалов сверьте число строк и байты в обоих направлениях с Traffic
Intelligence. Сравните операции и байты на диске при сопоставимой нагрузке.
Ускорение разбора журнала само по себе не доказывает экономию ресурса USB.

При перезапуске службы или досрочном завершении опыта оставьте весь час
только для диагностики. Замер диска может продолжаться после отката кода.
Сохраните в RAM время и причину остановки, проверьте исходные файлы и
дождитесь конца замера. После восстановления проверьте два свежих опроса
и выполните запрос через anyT с аутентификацией. Сверьте SQLite с JSONL
и сохранность всех событий в пределах срока хранения. Перенесите сведения
о прежних разрывах в новую точку отсчёта. Разберите каждый новый, пропавший
или продублированный разрыв.

## Учёт мобильных клиентов

Для согласованного пилота создайте каталог
`/tmp/ghostroute-mobile-accounting` с владельцем root и правами `0700`
и пустой файл `enabled` с владельцем root и правами `0600`. Файл действует
один час с момента последнего изменения. Время изменения в будущем
отключает пилот. Штатное
задание запускает чтение с позиции курсора,
если доступен Python из Entware, свободно не менее 128 МиБ ОЗУ по
`MemAvailable` и выключен swap. В Linux виртуальная память процесса
ограничена 48 МиБ. Курсор и временный файл замены занимают до 64 КиБ каждый.
Курсор хранит до 4096 IP-адресов клиентов, поэтому доступ к каталогу закрыт.

После успешной проверки журнала сборщик заменяет в том же каталоге RAM
файл `last-refresh`. В нём одна строка из четырёх целых чисел через пробел.
По порядку это время завершения в секундах Unix, признак использования
курсора (1 или 0), размер журнала на начало чтения и число разобранных байтов.
Если журнал не менялся, повторный проход может обработать ноль байтов.
Незавершённая строка при повторном разборе учитывается ещё раз. Проверку
хешей и физические чтения USB измеряют отдельно.

Сверяйте время с каждым запуском до следующей замены файла. После перехода
на запасной способ чтения могут остаться прежний курсор и старый отчёт.
Без свежего отчёта запуск нельзя засчитать. Ошибка записи отчёта не мешает
учёту. Состояние правил и приращения счётчиков проверяйте отдельно.

Курсор хранит адреса за текущий день из текущего журнала. При повторном запуске
сверяются идентификатор файла, метаданные и хеши ограниченных участков
в начале файла и у границы прочитанного. Первый запуск, смена суток,
ротация, усечение и обнаруженная перезапись приводят к чтению текущего
журнала целиком. Между ротациями сервис должен дописывать журнал в конец.
Перезапись с увеличением размера может остаться незамеченной, если оба
проверяемых участка сохранятся. Незавершённая последняя строка разбирается
заново после дописывания. Штатные правила учёта получают полный список
адресов при каждом запуске, в том числе после пересоздания межсетевого
экрана. Параллельные обновления курсора блокируются ядром. Прерванная запись
оставляет предыдущий курсор. При отсутствии данных, некорректном курсоре
или превышении ограничений применяется полное либо исходное потоковое чтение.

Полное чтение возобновится при первом запуске после истечения часа.
Для досрочного возврата удалите `enabled`.
Дождитесь окончания текущего обновления перед удалением каталога. При
перезагрузке настройка и курсор теряются. Локальная проверка использует
синтетический журнал в `tests/test_mobile_reality_accounting.py` этого модуля.

## Изолированный сборщик

Для согласованной диагностики создайте каталог
`/tmp/ghostroute-isolated-timing` с владельцем root и правами `0700`
и пустой файл `enabled` с владельцем root и правами `0600`. На момент
начала опроса файлу должно быть меньше часа. Время изменения в будущем
отключает диагностику. После завершения
штатного опроса прочитайте закрытый файл `last-poll.json` в этом каталоге.
В нём время завершения по UTC, фиксированные названия этапов,
длительность и процессорное время процесса в микросекундах и признак ошибки.
Если опрос прерывается из-за исключения, в результате отмечается ошибка и
записывается время с последнего завершённого этапа. Процессорное
время не учитывает дочерние процессы, а общая длительность включает
ожидание дочерних процессов и I/O. Сравните несколько успешных опросов,
прежде чем судить о задержках. Если процесс остановлен до публикации,
файл может содержать результат предыдущего запуска. Каждый результат
заменяет предыдущий. Для остановки удалите `enabled`. По окончании удалите
результат. Диагностика не пишет на USB. На время замеров оставьте штатные
SQLite, JSONL и контроль целостности в работе.

При выгрузке `export_check` измеряет сверку с текущим файлом,
`export_stream` — создание и потоковую запись нового файла,
`export_sync` — сброс буферов, fsync и закрытие, а `export_replace` —
атомарную замену. При совпадении файла этапы записи пропускаются.
В `export` остаётся время прочих операций. Для полной длительности
выгрузки сложите записанные этапы. Прерванный этап входит во время ошибки.

SQLite обновляет существующую строку канала на месте. Каждый опрос,
даже с прежними значениями счётчиков, сохраняет на диске новую отметку
времени. После перезапуска она определяет ту же границу следующего
интервала. Влияние на USB оценивайте по физическим записям за сопоставимые
интервалы.

Локальный тест `tests/test_isolated_channel_snapshot.py` по трассировке SQLite
показывает одну фиксацию транзакции при трёх новых разрывах и ноль при повторе
без изменений. Раньше было четыре и одна соответственно, включая пустую
транзакцию очистки. Показания счётчиков и изменения доступности фиксируются
вместе. Для канала D каждый журнал фиксируется вместе с позицией чтения,
а статус доступности записывается с последним журналом. В новой версии
удаление старых интервалов входит в транзакцию счётчиков. Время первого
прохода видно в `interval_expiry`, время фиксации входит в `ingest`.
В тесте со счётчиками и истёкшими интервалами остаётся одна фиксация вместо
двух. История разрывов и позиции чтения доступны до обработки D. После неё
`retention` повторно проверяет все три таблицы на момент выгрузки, включая
запоздавшие события. При ошибке первого удаления сборщик отменяет его до
записи счётчиков. Повторная ошибка останавливает публикацию. Физические
записи измеряйте по устройству. Даже без новых событий сборщик сверяет всю
сохранённую историю с JSONL, чтобы выявить повреждение или прерванную выгрузку.
