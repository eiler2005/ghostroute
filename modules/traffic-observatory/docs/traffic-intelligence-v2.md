# Traffic Intelligence v2

[Русский](#русский) · [English](#english) · [USB](usb-read-diagnostics.md)

## Русский

### Что можно узнать

Роутер раз в пять минут снимает дельты соединений. Штатный журнал DNS и
свидетельство начала соединения остаются основными источниками. Сначала
проверяйте доступные метаданные sing-box и путь запросов выбранных клиентов.
В журнале может оказаться только адрес. Даже если в конфигурации включено
определение протокола, наличие имени в журнале этим не гарантировано.
Запросы к другому резолверу и зашифрованный DNS могут обходить журнал.
Счётчик `eligible_dns_rows` показывает ответы для выбранных клиентов с
подтверждённой арендой в данном интервале. Ноль не доказывает отсутствие DNS.

Сборщик на VPS передаёт пару `traffic-facts` v3 и `traffic-evidence` анализатору
Traffic Intelligence. Он один раз проверяет факты и рассчитывает сводку сети
и детализацию по клиентам. Console отображает их. Для источников с полным
выходом через VPS нужны согласованные признаки политики в исходной выборке
и факте. Общий объём WAN и счётчики клиентов измеряют другое.

Профиль подтверждает клиента в конкретном входящем соединении. Его адрес
источника может быть общим или перейти к другому устройству. Поэтому этот
адрес сам по себе не связывает профиль с локальным трафиком. При отсутствии
независимой привязки клиент LAN остаётся отдельной записью. Сохранённый MAC
от прошлой аренды адреса не подтверждает текущего владельца. Для персональной
сводки нужен тот же ключ или однозначный адрес из реестра. Повторный импорт
обновляет сохранённые факты в пределах доступной истории без сброса базы.

В новой версии сборщик добавляет к строкам одного опроса метку
`i1:<начало или ->:<число строк>`. Начало берётся из предыдущего снимка
счётчиков. Проверяются inode, идентификатор загрузки и ход системных часов
по времени работы устройства. Время начала потока учитывается отдельно.
При обрезке удаляется весь старый опрос. Читатель отклоняет неполный пакет
и при заданной границе учёта принимает только подтверждённое начало на
границе или позже. Для старого формата сохраняется пропуск первого пакета.
Сначала обновите `traffic-evidence` на стороне импорта, затем сборщик.
Переход со старого снимка может дать один пропуск. При откате сначала
верните сборщик и дождитесь выхода новых строк из истории в RAM.

* H/F — байты с проверенным именем среди измеренных байтов потоков.
  A/H — байты распознанных по имени приложений среди байтов с именем.
  Совпадение приложения у нескольких кандидатов учитывается отдельно.
* В долю типов идут высокая и средняя уверенность. Возможное P2P-видео
  относится к низкой. Один транспорт не подтверждает трансляцию или VPN.
* Группы сетей включают только байты без имени. Они могут пересекаться
  с типами. Нельзя считать общий CDN подтверждением конкретного сервиса
  или добавлять такие байты в H или A. Скрытое имя остаётся неизвестным.
* Дополнительный сборщик имён и основной опрос имеют разные счётчики.
  Сводка показывает последние девять завершённых интервалов на момент
  формирования снимка. Остановка, отсутствие отчёта и пустой ответ различны.

### Ночные и пользовательские интервалы

Флаг `selectedUdpComparisonReady` требует байты новых UDP-соединений
выбранных клиентов в каждом из четырёх оцениваемых блоков ABBA. Для
`validate-hosts` наблюдатель должен подтвердить имена хотя бы у части
этих байтов и в сравнении, и в контроле. При отсутствии таких наблюдений
результат по UDP остаётся неопределённым. Успешная сверка TCP сохраняется.

До сравнения отметьте периоды, когда сетью почти не пользовались (`quiet`),
и периоды подтверждённого использования (`in-use`). Остальные оставьте
в группе `unconfirmed`. Ночной час, большой файл или метка приложения
сами по себе не доказывают присутствие человека.

Сформируйте [отдельный отчёт](#observation-context) для каждого непрерывного
периода. В тихие часы проверяйте стабильность, пропуски и фоновый обмен.
Для оценки обычного использования сопоставляйте подтверждённые периоды
с близкими объёмами и долями TCP, UDP и UDP через Full-VPS. Сравнивайте общий объём
и новые соединения отдельно. Доли вычисляются из сумм байтов. В суточном
итоге сохраняются все байты, включая ночные. Условия допуска остаются
одинаковыми для всех периодов.

### Работа пилота

Сохраните контрольное окно и проверьте свободную память, нагрузку и рабочие
каналы. [Час USB](usb-read-diagnostics.md) заканчивается до изменения сбора
имён. Затем используйте [команды](#commands) по одной, в отдельном каталоге
для каждого опыта. На роутере уже должен работать [режим DNS](guarded-dns.md).
Если из-за ошибки ext4 опыт USB отложен, отметьте его как отложенный.
Допускается отдельная проверка трафика с файлами только на внутренней
памяти JFFS и результатами в RAM. Сначала подтвердите разделение томов,
стабильность счётчика ошибок, доступность программ и работоспособность
каналов. При новых ошибках или деградации служб остановите опыт.
Устанавливайте проверенные файлы между опросами. Включение, замена DNS,
постоянная отладка, блокировка UDP и перезапуск служб для опыта не требуются.

1. В `admission` действуют 12 интервалов DNS. Требуются 200 МиБ до запуска
   Python и 180 МиБ после. Защитная остановка при снижении ниже 150 МиБ,
   лимит RSS 32 МиБ и ограничения нагрузки и I/O сохраняются. Для создания
   плана [команда запуска](#commands) передаёт свежий замер памяти из оболочки.
   Без замера контроллер требует 200 МиБ после загрузки. Устанавливать
   значение вручную или повторно использовать прежний замер нельзя.
2. В `abba` идут 6 интервалов DNS, 12 интервалов наблюдения за началом
   соединений выбранных клиентов и ещё 6 DNS. Требуется 200 МиБ до и после
   запуска. В каждый момент допускается только один дополнительный источник.
   Пакеты не сохраняются. Проверяется владелец адреса, время и поколение
   данных. В первых двух интервалах каждого нового режима возможен перенос
   ответов. Они проверяются, но в сравнение не входят.
3. Сравнивайте долю байтов с именем для новых соединений, отдельно для
   выбранного UDP и всех потоков. Учитывайте различия объёма и состава.
   Пропуск, потеря пакетов, рассогласование следующего опроса или обрезка
   делают сравнение диагностическим. При неполном сравнении победителя нет.
4. После корректного сравнения проверьте выбранный вариант на девяти новых
   интервалах. Требуются три блока по 10 МиБ или больше, H/F от 45% и A/H
   от 80%. Ориентир H/F равен 60%. Проверьте также свежесть и действующий
   [контроль качества](../../../docs/traffic-quality.md). Успех проверки
   сам по себе не включает постоянный режим.

По истечении плана возобновляется обычный защищённый DNS. После перезагрузки
план исчезает. Для досрочной остановки выполните `stop`. Дождитесь следующей
выборки и импорта на VPS, выполните `report`, сохраните только сводки.
Перед новым этапом удалите только проверенные файлы завершённого опыта
при отсутствии активного читателя. Изменение времени или активный старый
опыт блокируют продолжение. При откате восстановите предыдущие проверенные
файлы и убедитесь, что основной сбор, DNS и рабочие каналы исправны.

### Эксплуатация на VPS

Таймер `ghostroute-network-catalog.timer` ежедневно обновляет локальный
справочник публичных диапазонов. Внешним источникам не передаются адреса
клиентов и назначений. Проверяются размер, контрольная сумма CSV и общая
версия двух списков префиксов. При ошибке остаётся предыдущий файл.
Данные старше семи суток исключаются. Если справочник недоступен, остальные
вычисления продолжаются. Инструкции по выпуску и возврату приведены ниже.

## English

### Evidence and ownership

The five-minute router sampler owns connection deltas. First inspect available
sing-box metadata and the resolver path. An IP-only route record carries no
name, even when protocol detection is enabled. A client may bypass the local
DNS log. A zero count of current, lease-verified `eligible_dns_rows` for the
selected group cannot establish that the client used no DNS.

The VPS collector passes the paired raw evidence and v3 facts to Traffic
Intelligence. One validation pass produces both the LAN and per-client views.
Console renders the result. Full-VPS attribution requires matching source
policy proof on both sample and fact. WAN counters are a separate measurement.

An authenticated profile identifies the client on that inbound connection.
Its source address may be shared or reassigned. The LAN client stays separate
unless independent evidence links the two. A cached MAC from a previous lease
does not identify the current owner. A private summary needs an exact
key or one unambiguous registered address. Replay updates retained facts
within the available history without resetting the database.

The new sampler appends `i1:<start or ->:<row count>` to every row of a
poll. The start comes from the previous counter snapshot after checking
its inode, boot ID and wall time against uptime. Connection start is a
separate field. RAM eviction discards whole polls. The reader rejects
incomplete batches. With an accounting cutoff it accepts tagged batches
only when the verified start is at or after the cutoff. The legacy format
still skips the first retained batch. Upgrade the import-side
`traffic-evidence` reader before the sampler. A legacy baseline can leave
one transition gap. Roll back the sampler first and keep the new reader
until all tagged rows have aged out of RAM.

* H/F counts verified name bytes among eligible flow bytes. A/H counts catalog
  applications among named bytes. Shared-address application consensus stays
  separate. Only high and medium confidence count toward type coverage.
* A possible P2P video classification is tentative. UDP on the HTTPS port
  alone cannot prove QUIC, a broadcast, a VPN or an application. Network
  ownership groups only unnamed bytes and can overlap with traffic types.
  Shared infrastructure and hidden names never increase H or A.
* The optional reader status covers nine elapsed slots at snapshot generation.
  Its skipped, missing and completed slots are independent of regular flow
  polls. A complete observation can be empty. The RAM sampler sends at most
  nine timestamp and outcome pairs through the existing fixed status read.

### Observation context

`selectedUdpComparisonReady` requires newly opened selected UDP bytes in
each of the four scored ABBA blocks. For `validate-hosts` the host reader
must also have confirmed names for some of those bytes during both the
comparison and the control. Without such evidence the UDP result stays
inconclusive. TCP reconciliation remains valid independently.

Label a contiguous period before comparing results. Use `quiet` for known
low usage, `in-use` for confirmed activity and `unconfirmed` otherwise.
Time of day, transfer size and an application label alone cannot establish
human activity. Use quiet hours to check continuity and background volume.
Compare confirmed periods with similar volume, transport mix and share of
UDP through Full-VPS. Inspect new connections separately from all flows.

Run the offline command once per period with consecutive anonymous
`snapshot-v2` files in chronological order. Each file covers up to 24
five-minute slots. A period can cover up to 288 slots.

```sh
node modules/traffic-intelligence/bin/name-trial.mjs context-v2 quiet first.json next.json
node modules/traffic-intelligence/bin/name-trial.mjs context-v2 in-use session.json
```

The report sums bytes before computing ratios. Missing or clipped polls
prevent a score for that period. These descriptive results do not authorize
promotion or replace the router receipts. All bytes remain in the daily
totals and the release thresholds still apply.

### Procedure

Preserve the control window. Check resources and protected channel health.
Finish the [one-hour USB pilot](usb-read-diagnostics.md) separately. Start
from [guarded DNS](guarded-dns.md). After local verification, stage the
reviewed scheduler, facts sampler, event and DNS readers, `lan-name-v2.py`,
`lan-flow-hosts.py` and its existing helper `lan-quic-initial.py` together
between polls. Verify ownership and checksums, preserve the DNS opt-in and
retain the previous versions. The extra helpers alone cannot arm a run.
Keep normal routing, resolver policy, logging level and channel recovery.

If ext4 errors put USB testing on hold, keep that stage marked as deferred.
For an independent traffic trial, first verify separate JFFS and RAM mounts,
a stable error count, readable executables and healthy channels. Install only
the traffic files on internal JFFS and keep trial results in RAM. Stop the
trial if errors recur or service health degrades. Leave both USB helpers and
their opt-in markers untouched.

| Stage | Slots | Available MiB before / after Python | Decision |
| --- | ---: | --- | --- |
| `admission` | 12 | 200 / 180 | Record starts, pressure, loss and handoffs |
| `abba` | 24 | 200 / 200 | DNS × 6, selected host observations × 12, DNS × 6 |
| `validate-dns` or `validate-hosts` | 9 | 200 / 200 | Independent validation after a complete comparison |

The run uses one optional reader at a time. The 150 MiB stop, 32 MiB RSS
limit, no-swap requirement and [load and I/O checks](guarded-dns.md#resource-limits-and-diagnostics)
continue throughout. The selected observer verifies lease ownership and
the witnessed start, keeps bounded metadata in RAM and retains no packets.
The scheduler uses both wall time and uptime, skips late starts and reverts
to guarded DNS at expiry. Reboot discards the plan. No laptop is needed
during a stage.

### Commands

Use one stage per invocation. Run the controller on the router as the
operator. Replace the stage argument only after reviewing the preceding run.
`stop` ends an active run early. No other router service is stopped.

For `admission` the trusted shell measures memory immediately before launching
the controller. Never substitute a constant or reuse a previous reading. If
the measurement is omitted the controller requires 200 MiB after Python
starts. The scheduled reader independently checks its own resources each
time. Other stages use plain `arm` with the stage name and no extra argument.

```sh
(
  set -eu
  cd /jffs/scripts
  awk 'NF < 2 || $1 > 6 || $2 > 6 { exit 1 }' /proc/loadavg
  ram=$(awk '/^MemAvailable:/ { m=$2 } /^SwapTotal:/ { s=$2; seen=1 }
    END { if (!seen || s != 0 || m < 204800) exit 1; print m }' /proc/meminfo)
  exec /opt/bin/python3 -I -S -B lan-name-v2.py arm admission --prelaunch-ram-kib "$ram"
)
```

Read the status separately.

```sh
/opt/bin/python3 -I -S -B /jffs/scripts/lan-name-v2.py report
```

Wait for the final following poll, then regenerate the report. Keep only
`status.json` and `intervals.jsonl` from `/tmp/ghostroute-name-v2` privately.
After the final VPS import, run the checked capture script in a private VPS
directory containing the matched `name-trial.mjs`. Use the first epoch and
slot count in the status. Compare offline with the versioned CLI.

```sh
sh name-trial-capture.sh --v2 "$FIRST" "$SLOTS"
node modules/traffic-intelligence/bin/name-trial.mjs compare-v2 intervals.jsonl status.json "polls-v2-$FIRST.json" > result.json
```

Append `--after abba-result.json` for validation. Always use separate private
output directories. After the reader exits, retire only the verified finished
run directory before arming another. Preserve unexpected files for review.

All slots must pass, including the first two after an actual mode transition.
Exclude those two only from ABBA scoring. Compare named shares of newly opened
connections and selected UDP separately from all flows. Different traffic
mixes can dominate the result. Missing receipts, observed loss, clipping,
invalid spacing or a mismatched next-poll count preclude a winner. Validate
on nine fresh slots with three blocks of at least 10 MiB each, H/F ≥ 45% and
A/H ≥ 80%. The higher H/F target is 60%. Check the regular [freshness and
release gates](../../../docs/traffic-quality.md) separately. No automatic
promotion follows. To roll back, stop the trial, wait for the reader, restore
the reviewed file set and verify ordinary DNS, sampling and channel health.

### VPS release and rollback

Use the [analyzer procedure](../../../docs/traffic-types.md#operations) and
the [separate UI deployment](../../ghostroute-console/docs/operator-runbook.md#console-ui-release-and-git-rollback).
Install the reviewed VPS `traffic-evidence` reader separately, after verifying
that the [router command policy](../../../docs/console-router-ssh-access.md)
is unchanged. Restore that helper independently on rollback. Revert the
versioned analyzer and UI separately. Keep the database and settings intact.

The daily systemd timer runs a dedicated updater with 256 MiB and no swap.
It downloads the [public origin feed and checksum](https://github.com/sapics/ip-location-db)
and the [public service and cloud prefixes](https://docs.cloud.google.com/vpc/docs/access-apis-external-ip).
No observed address is submitted. The checksum detects a mismatched download.
The prefix publications must share a version. The worker mounts the resulting
IPv4 index read-only, with networking disabled. Conflicts with ownership are
withheld. Failed updates preserve the last valid file. Seven-day expiry
disables enrichment independently. Check `systemctl status ghostroute-network-catalog.timer`
and the last service result. When reverting to a release without the updater,
disable the timer, stop the updater and remove only its owned units after
the previous worker is healthy.

The worker replaces private `clients.json` before `latest.json`. Client detail
requires the same generation, interval and catalog, a unique digest and
consistent totals. The 256-client and 512 KiB limits bound this sidecar.
Client digests remain sensitive. Only the aggregate enters rotating history.
Do not publish evidence files, identifiers or deployment-specific examples.
