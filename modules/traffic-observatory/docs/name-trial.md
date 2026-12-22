# Controlled name observation

For the newer single-reader experiment use the
[bounded v2 procedure](traffic-intelligence-v2.md#english). The procedure
below is the separate legacy comparison.

[Русский](#проверка-источников-имён)

For ongoing DNS-only collection, see [Guarded DNS observation](guarded-dns.md).
Retire that mode and its installed optional readers before a new comparison.

The router keeps its usual five-minute collector. The temporary supervisor
starts only the two optional readers. The DNS reader checks replies for the
same LAN client. The host reader can associate a visible TLS name or existing
proxy log entry with a connection. Encrypted DNS and hidden names can leave
flows unidentified. A successful handoff means that the reader published a
batch, which can be empty or contain only proxy evidence.

## Operation

1. Run `tests/run-traffic.sh --dns`, `--accounting` and `--coverage`.
   Run `python3 -I -S -B modules/traffic-observatory/tests/test-lan-name-trial.py`
   on Linux to include the parent-death test. Check router health and previous
   trial ownership. Existing reader files in the scheduler directory, stop
   markers, old output or locks prevent a new start.
2. With deployment authorization, stage the reviewed `lan-name-trial.py`,
   `lan-dns-answers.py`, `lan-flow-hosts.py` and `lan-quic-initial.py` from
   [router](../router/) in a new private root-owned directory
   `/tmp/ghostroute-name-trial` (0700). Verify each checksum. Keep these
   copies away from the scheduled scripts. Start the supervisor from its
   directory in a detached session with stdin, stdout and stderr disconnected.
   Use `/opt/bin/python3 -I -S -B ./lan-name-trial.py`. The default is 432
   five-minute intervals. An explicit `--slots` can shorten the run.
   To resume a stopped plan, preserve the previous directory separately and
   use a fresh directory. Set `--offset N` to the number of five-minute slots
   from the original start to the next scheduled boundary. Verify that the
   new `first_epoch` and remaining `slots` still fit the VPS capture windows.
   Compare each run against its own log and status.
3. Read `status.json` and `intervals.jsonl` in the same directory. Check both
   child processes during a joint slot, the next batch receipt, memory and
   the existing collector. Avoid simultaneous catalog deployments and
   installations of the permanent readers. No new cron or boot job is required.
4. To finish early, create the empty file `stop` in the trial directory.
   Confirm the final state, remaining reader processes and lock ownership.
   Normal exit removes owned evidence files and locks. An unkillable child
   stops new work and retains its lock. After abnormal termination check for
   surviving readers and an independent installation before removing any
   leftover files. Keep the two small reports until comparison.

The supervisor requires tmpfs, no swap, at least 200 MiB available to start
and load averages no higher than six. Each interval allows 25 seconds to
start at 180 MiB or above with I/O wait below 10%. The previous batch can
wait up to 30 seconds for the ordinary sampler. Readers pause immediately
below 150 MiB. After a memory pause they can resume on a later slot once
memory recovers to 200 MiB. The following limits apply to continuous
pressure in every mode. They tighten before the optional proxy log read.
Elapsed pressure carries across the boundary.

| Condition | First 280 seconds | Final 20 seconds |
|---|---:|---:|
| Available memory below 180 MiB | 10 s | 5 s |
| I/O wait at least 10% | 20 s | 12 s |
| I/O wait at least 35% | 15 s | 8 s |
| I/O wait at least 60% | 10 s | 7 s |

Missing RSS readings for a running process or combined supervisor and
reader RSS above 64 MiB stop the trial.
It ends the trial below 100 MiB immediately or below 128 MiB continuously
for ten seconds. These are sampled limits. Children are bound to their
parent and their own deadline. A reboot clears the trial and its receipts.

## Measurement

Blocks last 90 minutes. Each six-hour cycle covers both readers, the usual
collector alone, DNS alone and host evidence alone. The order rotates across
cycles. The readers publish bounded batches in the existing private RAM
directory. Names can therefore appear in normal Console history. The
ordinary routing policy, packet forwarding and resolver configuration stay
unchanged. Existing connections can retain a label across blocks.

On the VPS use a private directory with [name-trial.mjs](../../traffic-intelligence/bin/name-trial.mjs)
and [name-trial-capture.sh](../../traffic-intelligence/vps/name-trial-capture.sh).
Schedule two one-shot captures. The first takes `first_epoch` and 216 as
arguments. Add 64,800 seconds to the start for the second 216 slots. Run each
75 minutes after its segment ends, before the shortest raw retention window.
The helper reads SQLite inside Console through Traffic Intelligence in
read-only mode and atomically saves aggregate counts on the host. A delayed
or missing import may leave holes. Copy only the numeric reports to a
private comparison directory alongside the router receipts.

```sh
node modules/traffic-intelligence/bin/name-trial.mjs compare intervals.jsonl status.json polls-*.json
```

Check the actual mode and the following poll receipt. Reject clipped,
mismatched and incomplete intervals. Skip two good intervals after a change
or interruption. Use the ratio of byte sums. Compare `opened` for traffic
with a known connection start inside the slot, including time before a
delayed reader launch. Inspect `start_s` and `stop_s` for exposure. Use `all` for the overall
impact, including older connections. The host share counts bytes named
independently of the retained DNS matches. Overlap, traffic mix, missing
connections and conflicting names limit causal interpretation. Report
the DNS share, host share, app share among named bytes, TCP and UDP
separately. This diagnostic never replaces the [live quality check](../../../docs/traffic-quality.md).

# Проверка источников имён

Для нового опыта с одним дополнительным сборщиком используйте
[описание v2](traffic-intelligence-v2.md#русский). Ниже описан прежний режим.

Для постоянного наблюдения есть [отдельный режим DNS](guarded-dns.md#дополнительный-сбор-dns).
Перед новым сравнением выключите его и уберите установленные дополнительные
скрипты из каталога планировщика.

Штатный сбор выполняется раз в пять минут. Временная программа запускает
дополнительные источники по расписанию. Первый сверяет ответ DNS с клиентом,
второй ищет открытое имя сервера в начале соединения или подтверждение в
существующем журнале прокси. Содержимое трафика не сохраняется. Пустая
публикация возможна даже при штатном завершении процесса.

В каждом шестичасовом цикле четыре блока по 90 минут. Работают оба источника,
только штатный сбор, только дополнительные ответы DNS либо только имена
соединений. Порядок сдвигается в следующем цикле. По умолчанию опыт длится
36 часов. Файлы размещаются в закрытом каталоге tmpfs отдельно от постоянных
скриптов. Пошаговая установка и команды приведены [выше](#operation).
Счётчики и маршруты остаются прежними. Собранные имена могут появиться в
обычной истории Console и сохраниться у уже открытых соединений.

Для запуска нужны 200 МиБ доступной памяти, выключенный swap и средняя
нагрузка не выше шести. В начале каждого интервала программа до 25 секунд
ждёт как минимум 180 МиБ и ожидание диска ниже 10%. Предыдущая порция
доступна штатному сборщику до 30 секунд. Ниже 150 МиБ дополнительные
процессы останавливаются сразу. После паузы из-за нехватки памяти они могут
возобновиться в следующем интервале при восстановлении памяти до 200 МиБ.
В таблице указана длительность непрерывной нагрузки до паузы для всех
режимов. Перед возможным чтением журнала прокси пороги становятся строже.
Время нагрузки при переходе учитывается целиком.

| Условие | Первые 280 секунд | Последние 20 секунд |
|---|---:|---:|
| Доступно меньше 180 МиБ | 10 с | 5 с |
| Ожидание диска от 10% | 20 с | 12 с |
| Ожидание диска от 35% | 15 с | 8 с |
| Ожидание диска от 60% | 10 с | 7 с |

Если сумма RSS превысила 64 МиБ или память работающего процесса измерить
не удалось, опыт завершается. Ниже 100 МиБ он завершается сразу, ниже 128 МиБ —
через десять секунд непрерывной просадки. Для ручной остановки создайте
файл `stop` в каталоге опыта. Проверьте `status.json` и отсутствие дочерних
процессов. Перезагрузка удаляет журнал опыта и отключает сборщики.
Для продолжения в новом каталоге `--offset N` задаёт номер ближайшего
интервала от исходного старта, начиная с нуля. Проверьте совпадение
расписания с окнами VPS. Сравнивайте каждый запуск по собственному журналу.

VPS дважды сохраняет обезличенные счётчики за 18 часов с запасом на
поступление данных. Команда [сравнения](#measurement) проверяет передачу
каждого интервала по следующему штатному опросу. Первые два успешных
интервала после смены режима или прерывания идут на прогрев. Основное
сравнение `opened` относится к соединениям с подтверждённым началом в этом
интервале, включая задержку до запуска сборщиков (`start_s`). В `all`
входят также более ранние соединения. Сравнивайте доли по
суммам байтов с учётом пропусков, объёма TCP и UDP. Разные часы могут
отличаться по составу нагрузки. Решение о постоянном включении требует
отдельной проверки свежести данных, качества и запаса памяти.
