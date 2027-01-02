# Guarded DNS observation

The [time-limited v2 comparison](traffic-intelligence-v2.md#english) overrides
only the extra reader during an armed RAM plan. The limits below apply outside it.

[Русский](#дополнительный-сбор-dns)

Experimental, opt-in. The router still uses the configured resolvers. The
additional reader passively pairs visible IPv4 DNS questions and answers
on the LAN. It issues no lookups and changes no routing, firewall or proxy
rules. Encrypted DNS, cached answers and shared destinations can leave a
connection unnamed.

## Data path

1. The existing five-minute `TrafficEvidence` job reads the DNS log and
   snapshots counters. A healthy poll can start the connection listener
   and one low-priority `lan-dns-answers.py --guarded` process. The host
   reader never starts from this scheduler.
2. The reader matches the question, client, resolver and reply. It checks
   the DHCP lease before and after capture and limits the TTL to ten minutes.
   Only a finished batch can replace the main RAM file. The lock carries lease
   tokens tied to this exact generation. No packets or USB logs are saved.
3. At the next poll, `lan-flow-events.py` accepts a pair written in the
   previous slot's final 20 seconds, within 30 seconds of the new slot.
   It verifies ownership again under a shared lock. An exact journal
   duplicate cannot restore an answer rejected for a changed owner.
   Only evidence preceding a witnessed connection start can name it.
4. The regular sampler owns all bytes. Traffic Intelligence on the VPS
   calculates coverage from the existing facts. Console displays the
   result. A successful batch may be empty or contain carried answers.
   Compare named bytes against all eligible bytes over the same period.
   Report missed polls and guarded skips separately. Do not mix the
   [comparison trial](name-trial.md) with ongoing observation.

## Installation and rollback

- Run `tests/run-traffic.sh --collection`, `--coverage` and the Linux
  tests in `modules/traffic-observatory/tests/test-lan-dns-guard.py`.
  Archive the previous trial, verify it stopped and retire its directory
  and owned temporary files. Investigate unknown files or active locks.
- Between polls, install `cron-traffic-evidence` **first**, followed by
  `lan-flow-events.py` and `lan-dns-answers.py` from the same tested
  revision. Verify checksums and permissions. Enable last, by atomically
  installing a root-owned regular file `/jffs/configs/traffic-name-observer`
  with mode `0600` and exactly `dns` followed by one LF. Without it
  the default is ordinary collection. Neither full deployment creates it.
- Boot recovery registers the existing job. It retries on the next eligible
  poll after a reboot or resource skip. No laptop or additional cron is
  required. Check `lan-flow-facts.status`, a complete batch, the following
  poll and the next full VPS import. Check separately that counters are
  consistent and no host reader is running.
- Pause just the extra reader with `dns.disabled` in
  `/tmp/ghostroute-lan-flow`. Remove that temporary flag to resume.
  For a persistent stop remove the opt-in. The live reader checks it
  about once a second. Confirm exit before removing its files. Keep
  the guarded scheduler, or retire **both** optional readers before
  restoring a legacy scheduler which starts them on file presence.
  Preserve the ordinary log cursor, byte counters and history.

## Resource limits and diagnostics

The reader defers socket and address handling until capture and hashing
until publication. A poll that stops during admission avoids loading these
modules. The same memory checks apply during capture and publication.

The shell requires 200 MiB available before starting Python. Between
180 and 200 MiB it can retry once after three seconds when the primary
poll finishes early. Only the ordinary DNS child receives the final
check time and KiB reading in `GHOSTROUTE_DNS_PREFLIGHT`. Both values
are local to this invocation. Never set or replay them manually.

For at most five seconds from that check in the same slot, the reader
can count up to 10 MiB of its own anonymous resident memory towards
the 200 MiB startup budget. It samples `RssAnon` once before capture.
At least 190 MiB must remain available. Shared mappings earn no credit.
The allowance requires a plausible measurement within RSS and total
RSS at most 30 MiB. A missing, stale or invalid reading, a kernel
without that field or an older scheduler keeps the full 200 MiB check.
A backward clock adjustment cannot extend the allowance. The ordinary
reader still has until second 25 to start. A memory skip records
`start_memory` in RAM. The admission record keeps raw available memory
and, when applicable, the separate `credit_kib` allowance.

Admission requires zero swap, one- and five-minute load averages at most
six and measured I/O wait below 10%. Only admission uses the allowance.
Capture, checkpoints and publication use real available memory. RSS above
32 MiB, available memory below 150 MiB or excess load stops capture.
Below 100 MiB the guard records a separate critical stop reason.
Below 180 MiB the grace period is ten seconds, five in the last 20
seconds. Sustained I/O wait at 10%, 35% or 60% stops capture after
20, 15 or 10 seconds respectively, reduced to 12, 8 or 7 near handoff.

Private tmpfs holds `lan-dns-guard.status.json` and up to 288 records
in `lan-dns-guard.history.jsonl` under `/tmp/ghostroute-traffic-evidence`.
The journal lists timestamps, result, reason, row count and resource
extremes. Memory stops apply even during admission. The last admission
sample and its blocking reason survive a late timer wakeup.
The `handoff` counts describe the **previous** interval. Compare
its fact count with the VPS sample count and check for clipped input or
dropped groups. A skipped shell launch has no reader record. A reboot clears
RAM. Treat missing records as unknown. Keep all evidence private.

The guarded reader reuses the captured rows when publishing a full batch.
It streams the previous lease marker against the current leases and stops
merging when the history limit is exceeded. The separate checkpoint and
laboratory lifetime measurements keep their original rows. This reduces
temporary allocations at publication. Admission and stop limits still apply
to the entire process.

### Early DNS answers

At 150–159 seconds the ordinary `--guarded` reader checks packet loss,
resources and leases. The private history records only counts and timing in
`prefix`, including zero TTL answers. It keeps whole records within 128 KiB.
Before the channel poll at +180 seconds the reader may also save up to
1,024 answers in the separate private tmpfs pair `lan-dns-prefix.tsv` and
`.lock`. This requires at least 200 MiB available, RSS at most 30 MiB and
I/O wait below 10%. Prior complete answers count towards the cap and retain
their expiry and conflict checks. No extra collection runs under pressure.

Only a subsequent `memory` or `iowait` stop with `partial=true` permits this
handoff. Within 30 seconds of the next slot the consumer checks the receipt,
both file generations, lease, TTL and observed connection start. The start
must fall within the captured span, strictly before the checkpoint. A complete
batch takes precedence. Partial windows stay `skipped`. They cannot pass the
reader check or supply the comparison trial. Missing proof gives no credit.
Outside the captured span, only the ordinary journal may supply a DNS name.
An unexpired duplicate remains a candidate there. A second valid name
keeps the destination ambiguous. Lease and TTL vetoes still apply.

The next ordinary run retires its previous verified checkpoint. An orphaned
file blocks new checkpoints. Inspect it only after the reader exits. To
disable this path alone until reboot, place `dns.partial.disabled` in
`/tmp/ghostroute-lan-flow`. Remove that flag to resume. Upgrade both readers
together between polls. Keep the ordinary counters and resolver unchanged.

**Upgrade from `2da5134`.** The unpatched `5d7878b` consumer can drop a
valid journal candidate after the checkpoint and assign the remaining name.
Keep the existing guarded scheduler. Between polls, install the corrected
`lan-flow-events.py` first, then `lan-dns-answers.py` from the tested pair.
The older consumer ignores partial files. Both versions read full batches.
For rollback, pause partial handoffs, wait for the active capture to finish
and restore the two files in reverse order. Check for orphaned checkpoints
before enabling partial handoffs again.

## Native primary day

Use this opt-in experiment only after approval and the local native DNS,
TCP, DNS, accounting and Traffic Intelligence checks. Build the static ARM64
binary as below. Preserve the active release, the production marker and the
scheduled job. Stop the diagnostic supervisor and cancel any queued pilot
before starting the replacement. No diagnostic export or new key is required.

For 12 or 288 polls the event listener starts one bounded native DNS worker and
receives its final status through a pipe. Both readers use one read-only,
unlinked lease snapshot in private tmpfs (up to 256 KiB). The publisher reads
the live mapping again. It rejects a torn read and excludes missing, expired,
ambiguous or reassigned owners. An unrelated renewal between the two reads
preserves the other clients. The consumer checks ownership again.
The publisher uses the existing TTL, conflict, history and lease
marker publisher after saving the connection counters. TLS runs in the same
event loop with netlink priority. Only a verified start, stream identity,
application server name and stable owner can contribute. A port alone gives no
credit. The normal five-minute feed supplies the existing VPS analyzer and
Console. A rollback restores the original readers for subsequent polls and
preserves the ledger.

While healthy, each reader seals a prefix every 30 seconds through second
270. DNS keeps one private snapshot of at most 1,024 rows, including TTL
vetoes. A larger set leaves the previous checkpoint intact. TLS retains
only bounded metadata and requires the entire three-second matching margin
inside the observed interval. Only memory or I/O pressure can offer a
checkpoint. A failed drop check invalidates the slot. The next poll verifies
the plan, lease ownership, publication and connection start. The end of the
prefix is exclusive. A complete capture takes precedence. The aggregate RAM
log records a DNS cut in seconds and a separate TLS partial status. Count
neither as a complete observation. The existing partial-disable flag applies
to both readers. Test the consumer with the text timestamp from the
snapshot command line. Check accepted source rows in the next poll as
well as the capture receipt. A receipt alone cannot prove attribution.

Before the primary socket opens, a soft memory refusal (150 to below
180 MiB available) can recover. Native DNS rechecks at most three times
at 1.05-second intervals. TLS keeps draining netlink without a capture
socket for at most ten seconds from setup. Where libc supports it, the
listener returns unused pages once before starting the worker. The retry
requires the same 180 MiB, measured I/O wait below 10%, valid plan,
storage and load. Below 150 MiB the optional reader stops immediately.
Neither reader publishes a prefix starting after second 25. An admission
retry cannot extend the slot, the pause schedule or the experiment.

Use the supervisor with `native-day --hour` for a 12-poll diagnostic or
`native-day --day` for 288 polls. The shell, Python and C readers enforce
the same length. At the hour boundary the next capture is already back on
the ordinary path. Allow 40 seconds to confirm the final poll and restore
the original files. Count the 12 polls ending at minutes 5 through 60.
The opening poll belongs to the preceding window. Neither a pause nor a
successful hour authorizes another slot or a daily run. See the
[Console and CLI status](../../../docs/release-quality.md#primary-observation-hour). The private
summary may append five fields after the DNS cut. They record stage, native
error code, seconds from the slot start to capture exit, native minimum
available KiB and original DNS outcome. A dash means unavailable. Code 3
means socket, 6 output and 7 clock. Code 0 with a failure identifies a
failed final check. The stage distinguishes checkpoint writes from final
publication and the Python handoff. The combined minimum includes listener
checks. An original memory stop can precede a later failure in prefix validation.
Treat RSS limit violations as worker faults.

Stage the reviewed files in root-only tmpfs under
`/tmp/ghostroute-native-day`. The supervisor `native-day --day` checks the
source and payload manifests and a `start` record containing the first epoch,
projected boot uptime and boot ID. Use a five-minute sampler boundary and
180 MiB available for the shell supervisor. The regular additional Python
reader retains its separate 200 MiB preflight. The supervisor temporarily binds the cron script and
the three listener helpers. The cron schedule and persistent scripts stay
unchanged. The native worker requires 180 MiB to start, stops below 150 MiB
or on sustained pressure, and limits its own peak RSS to 5 MiB. Check the
native high-water mark separately from the listener RSS.

Create `stop` in the supervisor directory for early rollback. An unexpected
clock or storage change, a missing service, a lost primary poll, critical
memory pressure (below 100 MiB on a check or below 128 MiB for ten seconds)
or two successive technical faults in either DNS or TLS trigger rollback. Six consecutive resource
refusals pause only supplemental DNS and TLS for three polls (15 minutes).
Retry on the next poll under the same guards. The primary counters and
health checks continue. Pauses never extend the selected deadline.
A missing heartbeat returns collection to the regular path on the
next poll after 45 seconds. The supervisor restores the bind mounts, checks
original hashes and keeps only aggregate status lines in a private RAM log.
Check `restored=1`, normal publication, the channel checks and the next
regular receipt. Never leave the diagnostic and replacement modes armed together.

A failed health check adds one optional line immediately before the final
`end` record. Its format is `cause <code> ram_kib=<value> low_s=<value>`.
Exclude it from the count of closed polls. `memory` means an immediate
stop below 100 MiB. `sustained` means at least ten seconds below 128 MiB.
`low_s` is the duration since the first consecutive low reading. A dash
means unavailable. Other codes distinguish missing memory data, swap,
clock drift, deadline, requested stop, working directory, storage, policy,
service (one-based position in the supervisor list) and heartbeat failure.
No additional file or periodic write is required.

The listener defers hashing, timestamp parsing and JSON imports until the
corresponding operation. Check resident memory during capture separately
from the publication peak. After a rollback the listener can finish the
ordinary flow batch. It checks the original plan generation and stop flags
before entering the DNS publisher, so an expired worker cannot replace
the regular receipt simply by reaching the end of its slot. The same
check gates the TLS receipt. Cleanup ignores repeated termination signals,
and the listener never waits on a stalled child while holding the baseline
lock.

## Native observer qualification

The [paired day](../../traffic-intelligence/docs/names-pilot.md) gives the
native fallback every other interval after a verified refusal. It uses a
6 MiB address-space limit and the existing 5 MiB peak RSS ceiling. It
does not replace the ordinary collector. Check entry and exit memory against
the minimum during capture. Skips never publish partial answers.

For the coordinated [five-hour or daily comparison](../../traffic-intelligence/docs/names-pilot.md)
the supervisor uses `--pilot-cycle` and reserves every third slot in a group
of five for DNS. This mode also accepts a confirmed Python startup refusal
through second 26 and rechecks it under the production lock. The standalone
`--hour` procedure below remains shell-only.

The optional Linux ARM64 program under `native/` runs separately for twelve
five-minute slots. It does not replace the scheduled reader. Only a fresh
`start_memory` refusal from the shell and a completed primary poll can
admit it. It takes the existing exclusive observer lock, requires 180 MiB
available, zero swap and low I/O wait, and stops a capture below 150 MiB,
on sustained pressure or above 5 MiB peak RSS. The address space limit is
6 MiB. A storage error counter change, clock jump or opt-out ends the run.
This cannot qualify the storage volume or change DNS policy.

Run `tests/run-traffic.sh --native-dns` with a C11 compiler on macOS and
Linux. Build a static executable on the matching Linux target with
`cc -std=c11 -Os -Wall -Wextra -Werror -fstack-protector-strong -static -s native/dns-shadow.c native/lan-dns-answers.c -o dns-shadow`
from the module root. Verify the digest and existing channel checks before
an authorized RAM-only run. Use a fresh root-owned, mode 0700 directory
`/tmp/ghostroute-native-dns` on tmpfs, umask 077, and run the binary
with `--hour` from there. No boot, cron, USB or production evidence changes.
The first slot starts at the next sampler boundary. Create `stop` there
to cancel. Collect the private receipt (epoch, outcome, accepted rows,
minimum available KiB, peak RSS KiB and peak I/O wait percent). Remove
only this run's files after exit. A missing terminal marker is incomplete.
Per-slot TSVs are immediately discarded. Successful rows measure collection
opportunity only. They do not prove additional domain coverage. Exclude
refusals and idle slots from quality comparisons and report them separately.

# Дополнительный сбор DNS

## Нативный сборщик на сутки

Только после согласования и локальных проверок DNS, TCP, учёта и Traffic
Intelligence. Сохраните прежний выпуск и исходные хеши, остановите
диагностический пилот и отмените отложенный запуск. Подготовьте статическую
сборку ARM64 и проверенные файлы в закрытом каталоге tmpfs
`/tmp/ghostroute-native-day`. Файл `start` содержит первую границу опроса,
ожидаемое время работы с загрузки и идентификатор загрузки. Перед стартом
`native-day --day` нужны 180 МиБ доступной памяти. До запуска штатного процесса
Python по-прежнему нужны 200 МиБ. Для диагностики используйте `native-day --hour` на 12 опросов.
Сценарии shell, Python и C ограничивают час двенадцатью интервалами.
Сверяются опросы с пятой по шестидесятую минуту. Первый опрос на входе
относится к предыдущему окну. Через час начинается штатный сбор, ещё до
40 секунд занимает последняя сверка и возврат файлов. Два технических
сбоя подряд у одного из источников DNS или TLS вызывают досрочный откат.
Пауза не продлевает час. Для суток нужно отдельное решение.

Если перед открытием сокета доступно не менее 150 МиБ, но
меньше 180 МиБ, DNS может повторить проверку до трёх раз с шагом
1,05 секунды. TLS продолжает принимать события netlink без сокета захвата
до десяти секунд от начала подготовки. Перед запуском процесса слушатель
однократно возвращает свободные страницы, если libc это поддерживает.
Для допуска нужны те же 180 МиБ, измеренный iowait ниже 10%, исправный
накопитель и допустимая нагрузка. При просадке ниже 150 МиБ дополнительный
сбор прекращается сразу. Для частичных данных начало наблюдения должно
быть не позднее 25-й секунды. Сроки и правила паузы сохраняются.
[Статус в Console и CLI](../../../docs/release-quality-ru.md#часовой-замер-в-основной-статистике).

В закрытой
сводке после границы DNS могут стоять пять полей. По порядку это этап, код
нативной ошибки, секунда завершения захвата, минимум доступной памяти в КиБ
по замерам нативного процесса и его исходный результат. Прочерк означает
отсутствие значения. Код 3 указывает на сокет, 6 на запись, 7 на часы.
Код 0 при ошибке означает сбой финальной проверки. Этап позволяет отличить
запись снимка от публикации и передачи в Python. Общий минимум включает
замеры обработчика. После остановки по памяти возможна отдельная ошибка
проверки фрагмента. Превышение лимита RSS считается ошибкой сборщика.

Скрипт проверяет контрольные
суммы и временно подменяет четыре файла через bind mount. Расписание,
маршруты, настройки DNS и постоянные файлы сохраняются.

В течение 12 или 288 опросов обработчик соединений запускает один нативный сборщик
DNS. Процессу нужны 180 МиБ для запуска, при снижении ниже 150 МиБ или
длительной нагрузке он завершает наблюдение. Пик его собственной памяти
ограничен 5 МиБ. Оба процесса читают один снимок аренд до 256 КиБ в tmpfs.
После открытия на чтение файл удаляется из каталога. Обработчик сохраняет
счётчики и заново читает действующие аренды. Изменение файла в процессе
чтения отменяет публикацию. Между чтениями допускается продление аренды.
Исчезнувшие, просроченные, спорные и сменившие владельца адреса исключаются.
При получении результатов владелец проверяется ещё раз. Для TLS проверяются начало соединения,
идентификатор потока, имя сервера, отсутствие конфликта и владелец адреса.
Результат попадает в штатный поток данных на VPS. Console читает готовые итоги.

Пока ресурсы в норме, каждые 30 секунд до 270-й секунды включительно
сборщики фиксируют проверенную часть интервала. DNS хранит в RAM один снимок
до 1 024 строк с учётом запретов по TTL. При превышении лимита остаётся
предыдущий снимок. Для TLS весь допуск в три секунды по обе стороны от
начала соединения должен попасть в проверенный отрезок. Правая граница
исключается. Использовать часть интервала можно только при остановке из-за
памяти или ожидания ввода-вывода. Потеря пакетов при проверке отменяет
выборку. При передаче снова проверяются план, владелец, файлы и начало
соединения. Полная выборка имеет приоритет. В отчёте отдельно отмечаются
длина отрезка DNS в секундах и частичная выборка TLS. Они не засчитываются
как полные. Штатный флаг запрета частичных данных действует для обоих.
Проверяйте обработчик со строковой меткой времени из командной строки.
Затем сверяйте принятые источники имён в следующем опросе. Статус сборщика
сам по себе ещё не подтверждает, что имя удалось связать с потоком.

Для досрочного возврата создайте `stop` в каталоге запуска. Автоматический
возврат срабатывает при сбое времени, USB, служб, базового учёта, критической
просадке памяти (ниже 100 МиБ при проверке либо ниже 128 МиБ в течение
десяти секунд) или двух ошибках сборщика подряд. После шести отказов
по ресурсам подряд дополнительный сбор DNS и TLS пропускает три опроса
(15 минут) и повторяет попытку с теми же порогами. Основной учёт и контроль
состояния продолжаются. Паузы не продлевают выбранный срок в 12 или 288 опросов.
Если сигнал наблюдателя устарел более чем на 45 секунд, очередной опрос
использует прежний механизм. После возврата проверьте `restored=1` в закрытой
сводке в RAM, целостность исходных файлов, каналы, следующий опрос и данные
VPS. Уже опубликованная история сохраняется.

При сбое проверки перед итоговой строкой `end` может появиться одна запись
`cause <код> ram_kib=<значение> low_s=<значение>`. Исключайте её из числа
закрытых интервалов. Код `memory` означает немедленную остановку ниже
100 МиБ, `sustained` — не менее десяти секунд ниже 128 МиБ. Поле `low_s`
отсчитывается от первого подряд низкого показания. Прочерк означает, что
данных нет. Другие коды различают сбой чтения памяти, swap, рассинхронизацию
часов, истечение срока, ручную остановку, каталог, накопитель, настройку,
отсутствие службы (номер по порядку в контроллере, начиная с единицы)
и сбой обновления сигнала. Дополнительных файлов и регулярных записей нет.

Обработчик загружает библиотеки хеширования, разбора времени и JSON
при первом использовании. Измеряйте память во время сбора отдельно от пика
публикации. После отката обработчик завершает обычный учёт потоков.
Перед входом в модуль публикации DNS он проверяет поколение плана и признаки
остановки. Та же проверка защищает запись TLS. При возврате штатных
файлов повторный сигнал завершения игнорируется. Обработчик освобождает
блокировку основной выборки без ожидания зависшего дочернего процесса.

[Пилот v2](traffic-intelligence-v2.md#русский) на время меняет запуск
дополнительного сборщика. Вне окна действуют описанные ниже пороги.

Экспериментальный режим включается явно. Роутер продолжает использовать
настроенные DNS-серверы. Дополнительный процесс сопоставляет видимые в
локальной сети запросы и ответы DNS по IPv4. Он не отправляет запросов
и не меняет маршруты, сетевой экран или прокси. При шифровании DNS,
ответе из кеша или общем адресе нескольких сайтов имя может остаться
неизвестным.

## Как проходит сбор

1. Каждые пять минут штатное задание `TrafficEvidence` читает журнал
   DNS и снимает счётчики. После успешного замера могут запуститься
   обработчик событий соединений и один дополнительный процесс
   `lan-dns-answers.py --guarded` с низким приоритетом. Планировщик
   не запускает сбор имён из TLS и QUIC.
2. Процесс сверяет запрос, клиента, сервер и ответ, проверяет аренду
   DHCP в начале и конце наблюдения. Срок действия ответа ограничен
   десятью минутами. Основной файл в оперативной памяти заменяет только
   полная выборка. Файл блокировки связывает аренды с конкретной версией данных.
   Пакеты не сохраняются. Дополнительного журнала на USB нет.
3. В первые 30 секунд следующего интервала `lan-flow-events.py` принимает
   пару файлов за последние 20 секунд предыдущего интервала и под общей
   блокировкой повторно сверяет владельца адреса. При смене устройства
   точный повтор ответа в журнале не возвращает отвергнутое имя.
   Для привязки нужен ответ, полученный к моменту начала соединения.
4. Объём трафика по-прежнему измеряет штатный сборщик. На VPS модуль
   Traffic Intelligence считает покрытие по существующим данным, Console
   показывает результат. В успешной выборке могут быть только перенесённые
   ответы или ни одной строки. Сравнивайте долю байтов с именем за
   одинаковые периоды, отдельно указывайте пропуски и остановки защиты.
   Данные [сравнительного пилота](name-trial.md) учитывайте отдельно.

## Установка и откат

- Запустите `tests/run-traffic.sh --collection`, `--coverage` и на Linux
  `modules/traffic-observatory/tests/test-lan-dns-guard.py`. Сохраните
  результаты предыдущего пилота, проверьте его остановку и уберите
  его каталог и временные файлы. Сначала выясните происхождение
  незнакомых файлов и активных блокировок.
- Между замерами установите **сначала** `cron-traffic-evidence`, затем
  `lan-flow-events.py` и `lan-dns-answers.py` той же проверенной версии.
  Проверьте контрольные суммы и права. Последним атомарно установите
  обычный файл `/jffs/configs/traffic-name-observer` владельца root
  с правами `0600` и содержимым `dns` с одним переводом строки LF.
  Без него работает штатный сбор. Полное обновление файл не создаёт.
- При загрузке восстанавливается прежнее задание. После перезагрузки
  или пропуска новая попытка произойдёт при следующем подходящем замере.
  Ноутбук и дополнительное расписание не нужны. Проверьте
  `lan-flow-facts.status`, завершённую выборку, следующий замер и полный
  импорт на VPS. Сверьте счётчики и отсутствие процесса сбора имён TLS.
- Для временной паузы создайте `dns.disabled` в
  `/tmp/ghostroute-lan-flow`, для возобновления уберите этот флаг.
  Чтобы отключить режим надолго, удалите файл включения из `/jffs/configs`.
  Процесс проверяет его примерно раз в секунду. Дождитесь выхода.
  Оставьте новый планировщик или уберите **оба** дополнительных скрипта
  до возврата старого планировщика, который запускает их по наличию.
  Сохраните курсор штатного журнала, счётчики байтов и историю.

## Проверка нативного сборщика

В [суточном сравнении](../../traffic-intelligence/docs/names-pilot.md#ru) у
резервного сборщика есть возможность запуска через интервал после подтверждённого
отказа основного. Адресное пространство ограничено 6 МиБ, пик RSS ограничен
5 МиБ. Сопоставьте доступную память до и после работы с минимумом за интервал.
При остановке частичные ответы не публикуются.

Для [проверки за пять часов или сутки](../../traffic-intelligence/docs/names-pilot.md#ru)
режим `--pilot-cycle` отводит под DNS третий интервал каждой пятёрки.
Он также принимает итоговый отказ Python до 26-й секунды включительно
и повторно проверяет его под блокировкой. В самостоятельном режиме
`--hour` ниже подходит только отказ оболочки.

Отдельная программа из `native/` работает 12 пятиминутных интервалов на
Linux ARM64. Нужны свежий отказ оболочки `start_memory`, завершённый
основной опрос и свободная блокировка наблюдателя. Для запуска нужны
180 МиБ доступной памяти, отсутствие swap и низкое ожидание ввода-вывода.
Сбор прекращается ниже 150 МиБ, при длительной нагрузке или пике RSS
выше 5 МиБ. Адресное пространство ограничено 6 МиБ. Изменение счётчиков
ошибок накопителя, сдвиг часов и отключение режима завершают проверку.

Сначала выполните `tests/run-traffic.sh --native-dns` на macOS и Linux.
Команда статической сборки приведена выше. После проверки каналов и
контрольной суммы запустите согласованный тест с аргументом `--hour`
в новом каталоге tmpfs `/tmp/ghostroute-native-dns` (root, 0700, umask 077).
Старт со следующей границы опроса. Для отмены создайте файл `stop`.
Сохраните приватный итог (время, результат, число строк, минимум доступной
памяти и пик RSS в КиБ, пик ожидания ввода-вывода в процентах) и после
завершения удалите только файлы этого запуска. Без отметки `finished`
замер неполный. Временные таблицы сразу удаляются. Основной учёт, DNS,
расписание и USB остаются прежними. Число наблюдений само по себе
не показывает прирост распознавания. Отказы и пустые интервалы учитывайте
отдельно. Тест не подтверждает исправность накопителя.

## Ограничения и диагностика

Читатель загружает модули для сокетов и обработки адресов при сборе,
а для хеширования при публикации. Если проверка условий запуска не пройдена,
эти модули не загружаются. При сборе и публикации действуют те же проверки
памяти.

Перед запуском Python планировщик требует 200 МиБ доступной памяти. Если
основной опрос завершился рано и доступно от 180 до 200 МиБ, проверка
повторяется один раз через три секунды. Время и результат последней
проверки получает только штатный процесс дополнительного DNS через
`GHOSTROUTE_DNS_PREFLIGHT`. Не задавайте переменную вручную и не
используйте значение повторно.

В течение первых пяти секунд после проверки в том же интервале читатель
может включить в стартовый бюджет 200 МиБ до 10 МиБ собственной анонимной
памяти. Для этого он один раз читает `RssAnon` до начала наблюдения.
Доступными должны оставаться минимум 190 МиБ. Общие страницы не учитываются.
Значение должно быть положительным и не превышать RSS, а сам RSS должен
укладываться в 30 МиБ. Старый планировщик, отсутствие поля в ядре,
ошибка или устаревший замер сохраняют проверку полных 200 МиБ. Перевод
часов назад не продлевает срок. Условия запуска можно выполнить до 25-й
секунды интервала. При нехватке памяти в RAM остаётся `start_memory`.
В записи допуска хранится фактический объём доступной памяти, а при
применении поправки отдельно указывается её размер `credit_kib`.

Для допуска также нужны отсутствие swap, средняя нагрузка за одну
и пять минут не выше шести и измеренное ожидание ввода-вывода ниже 10%.
При сборе, промежуточном сохранении и публикации учитывается только
фактически доступная память. При RSS выше 32 МиБ, снижении доступной
памяти ниже 150 МиБ или превышении лимита нагрузки наблюдение прекращается
сразу. Ниже 100 МиБ журнал отмечает отдельную критическую причину.
Ниже 180 МиБ допустимы десять секунд,
в последние 20 секунд интервала — пять. При ожидании ввода-вывода
от 10%, 35% или 60% остановка произойдёт через 20, 15 или 10 секунд
соответственно, перед публикацией — через 12, 8 или 7 секунд.

В закрытом каталоге tmpfs `/tmp/ghostroute-traffic-evidence` находятся
статус `lan-dns-guard.status.json` и до 288 записей
`lan-dns-guard.history.jsonl`. Журнал содержит время, результат, причину,
число строк и показатели ресурсов. Защита памяти действует и во время
ожидания допуска. Последний замер при допуске и причина пропуска
сохраняются даже при задержке таймера. Счётчики `handoff` относятся к
**предыдущему** интервалу. Сверьте число записей с выборкой на VPS,
проверьте усечение входа и потерю групп. Если планировщик пропустил запуск,
записи не будет. При перезагрузке история в памяти очищается.
Отсутствие записи означает, что результат неизвестен. Данные приватны.

При публикации полной выборки сборщик с защитой повторно использует
строки текущего опроса. Он последовательно сверяет метки предыдущей
выборки с текущими арендами адресов и прекращает объединение при превышении
лимита истории. Контрольная точка и лабораторные измерения срока действия
сохраняют исходные строки. Это уменьшает временные затраты памяти при
публикации. Пороги запуска и остановки по-прежнему действуют на весь процесс.

### Ответы DNS за первую часть интервала

На 150–159-й секунде штатный сборщик `--guarded` проверяет потери пакетов,
ресурсы и аренды адресов. В поле `prefix` закрытого журнала остаются только
время и счётчики, включая ответы с нулевым TTL. Журнал хранит целые записи
в пределах 128 КиБ. До опроса каналов на 180-й секунде сборщик может также
сохранить до 1 024 ответов в отдельной паре `lan-dns-prefix.tsv` и `.lock`
в закрытом каталоге tmpfs. Для этого нужны минимум 200 МиБ доступной памяти,
RSS до 30 МиБ и ожидание I/O ниже 10%. Учитываются перенесённые ответы
прошлого полного окна, сроки действия и конфликты. При нехватке ресурсов
дополнительный сбор не запускается.

Только последующая остановка по `memory` или `iowait` с отметкой
`partial=true` разрешает использовать пару. В первые 30 секунд следующего
интервала обработчик проверяет квитанцию, поколения обоих файлов, аренду,
TTL и начало соединения. Оно должно попасть в наблюдавшийся отрезок строго
до контрольной точки. Полная выборка имеет приоритет. Неполное окно
остаётся в статусе `skipped`. Оно не проходит проверку сборщика и не даёт
имён в сравнительном пилоте. Недостаточные свидетельства отклоняются.
Вне этого отрезка имя может дать только штатный журнал DNS. Если запись
дублирует ещё действующий ответ, она остаётся кандидатом. При двух
подходящих именах выбор неоднозначен. Проверки аренды и TTL сохраняются.

Следующий штатный запуск убирает свою прошлую проверенную копию. Файл без
подтверждения блокирует новые копии. Проверяйте его только после остановки
сборщика. Для отключения этого механизма до перезагрузки создайте
`dns.partial.disabled` в `/tmp/ghostroute-lan-flow`. Для возврата удалите
этот флаг. Обновляйте оба обработчика между опросами. Счётчики и настройки
системного DNS сохраняются.

**Переход с `2da5134`.** В `5d7878b` без исправления обработчик может
потерять действующего кандидата из журнала после контрольной точки и
приписать соединению оставшееся имя. Сохраните действующий планировщик.
Между опросами установите сначала исправленный `lan-flow-events.py`,
затем `lan-dns-answers.py` из проверенной пары. Старый обработчик игнорирует
неполные выборки. Полные выборки читают обе версии. Для отката отключите
передачу неполных выборок, дождитесь завершения активного сбора и верните
файлы в обратном порядке. Перед повторным включением проверьте, остались
ли файлы контрольной точки без подтверждения.
