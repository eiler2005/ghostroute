# TCP name trial

[Русский](#русский) · [English](#english) · [Commands](#commands)

## Русский

Цель опыта — выяснить, сколько байтов без домена можно связать с именем
из начала TCP-соединения. Для каждой пары измерений Traffic Intelligence
берёт одни и те же дельты `traffic-facts` v3. В первом расчёте используются
штатные имена, во втором к ним добавляются проверенные имена TLS. Результат
остаётся диагностическим. Счётчики, DNS, правила маршрутизации, работающие
процессы и данные Console сохраняются.

### Сбор на роутере

* При наличии плана в оперативной памяти штатный обработчик conntrack
  подключает дополнительный фильтр начала TLS для прямых и управляемых
  соединений. События ядра обрабатываются первыми. Второй постоянный процесс
  не запускается. Обычная сводка публикуется до результата опыта.
* Нужны начало соединения в conntrack, совпадение обоих адресов и портов,
  транспорт, идентификатор поколения и неизменная аренда клиента. Допуск
  времени составляет три секунды. Повторное использование соединения,
  конфликт имён, ECH и неполное наблюдение исключают подтверждение.
  В журнале остаются имя, время, источник и контрольные значения для связи
  со строкой v3. Пакеты, URL, MAC и порт клиента туда не записываются.
* Начало наблюдения требует 180 МиБ доступной памяти после загрузки
  обработчика, нагрузки до 6 и измеренного iowait ниже 10%. Защита
  прекращает дополнительный сбор при давлении на память или ввод-вывод,
  превышении 32 МиБ RSS процесса, потере пакетов и смене состояния
  накопителя. Остановка касается одного интервала. Следующий интервал
  проходит собственную проверку. Пороги основного сборщика сохраняются.
* Максимум 24 пятиминутных интервала, 4096 пакетов, 512 событий и 256 КиБ
  журнала за интервал. Данные в tmpfs переживут отключение управляющего
  компьютера. Перезагрузка роутера их удалит. Досрочная остановка через
  файл `stop` описана ниже.

### Метаданные прокси

Проверяйте сборку, которой принадлежит работающий входящий маршрут.
Установленная рядом версия может иметь другой набор возможностей.
Адаптер читает один снимок уже разрешённого локального Clash API после
штатной публикации. Сам опыт этот API не включает. Короткие соединения
могут исчезнуть до запроса. Имя из API без независимого подтверждения
остаётся подсказкой. Сравнение с TLS доступно только при наличии
источника. Ноль запросов означает, что сравнения с API нет.

Перед проверкой API воспроизведите рабочую сборку по
[рецепту модуля](../../ghostroute-health-monitor/docs/egress-qualification.md)
и сверьте SHA-256 с закреплённым значением. Сохраните версии инструментов,
замены модулей, патчи и параметры компоновки. Добавьте только тег
`with_clash_api` в отдельную сборку для стенда. Прогоните локальную проверку
с одноразовым ключом, тестовым именем и отключённой внешней сетью.
Проверка подтверждает чтение видимого имени и исчезновение закрытого
соединения из снимка. Она не измеряет охват на рабочем роутере.

### Проверка имён UDP для Full-VPS

В [адаптере](../router/lan-clash-names.py) функция
`probe_selected_udp(config_path, leases, now)` делает один запрос к уже
настроенному локальному API. Передайте непустой словарь действующих аренд
из `read_leases` и время Unix в секундах. Для ранее полученного снимка используйте
`selected_udp_summary(payload, leases, now)`. Оба варианта возвращают
только числа. Планировщик их не запускает. Штатный `fetch` по-прежнему
возвращает только TCP.

В `eligible` входят уникальные сочетания адресов, портов и транспорта
для UDP к стандартному порту HTTPS через выделенный вход TPROXY.
Учитываются только источники из переданного набора аренд. Каждое сочетание
попадает в одну группу. В `with_name` есть корректное имя и допустимое время
начала наблюдения. В `ambiguous` попадают повторы, даже с одинаковыми именами.
В `unusable` отсутствует пригодное имя или время. Нулевые счётчики означают
пустую выборку, `None` означает отсутствие достоверного снимка.

Для контрольного опыта в изолированной сети направьте на один тестовый
вход два потока по очереди. Первый передаёт обычную датаграмму без имени,
второй начинает QUIC-соединение с известным тестовым именем. У первого
ожидается `unusable=1`, у второго `with_name=1`. При замене аренды клиента
на чужую в обоих случаях ожидается `eligible=0`. Повторные снимки одного
потока нельзя суммировать. Снимок не доказывает приложение, исходное имя
при ECH или покрытие байтов. Для зачёта имени нужно независимо подтвердить
соединение и его начало. Эти счётчики не меняют факты, отчёт TCP или Console.

### Сравнение на VPS

Передайте приватный журнал по защищённому операторскому каналу после
завершения опроса. Для вычислений нужен VPS с базой Traffic Intelligence.
Анализатор читает её без записи, выдаёт агрегаты и отдельно показывает
пропуски. Сравните число строк исходного опроса из следующей квитанции
с количеством фактов в базе. До публикации очередной сводки возможна
задержка. Отсутствие квитанции оставляет интервал диагностическим.
Для оценки обычной нагрузки выделяйте активные периоды отдельно от ночи.

Смотрите на три значения с общим знаменателем. `baselineNamedPct`
воспроизводит штатный расчёт. `candidateNamedPct` показывает результат
добавления новых имён при сохранении прежних. `conservativeNamedPct`
дополнительно исключает из распознанных байты, для которых проверенное имя
TLS противоречит исходной привязке. Все байты остаются в общем объёме.
Если консервативная доля ниже исходной, исследуйте причины расхождения
перед расширением опыта. Разные имена могут относиться к одному сервису.

В `dnsComparison` сравниваются только проверенные DNS и TLS одного
соединения. В каждом разрезе есть число дельт и объём в байтах, в том
числе с противоречиями. Одна дельта может относиться к долгому соединению.
Сравнивайте каждый разрез с `dnsComparison.all` отдельно.
Если сам факт или его DNS-привязка содержит конкурирующие имена,
сохраните байты в общем объёме без подтверждения домена. Отдельно
учитывайте расхождения корректной исходной привязки с независимым TLS.

* `byAgeAtBirth` измеряет возраст ответа DNS в момент открытия соединения.
  Границы групп составляют 10, 60 и 600 секунд. Это не время жизни записи.
* `byProofType` различает привязки из реестра соединений, по адресу
  клиента и по времени открытия.
* `byNameRelation` сначала проверяет точное имя, затем общее клиентское
  приложение по каталогу, вложенность доменов и прочие различия.
  Только точное имя считается совпадением доменов.

Остаток штатного расчёта разбит на четыре непересекающиеся группы.
Сначала выделяются несколько имён на адресе (`sharedDnsBytes`), затем
отклонённые привязки (`rejectedNameBytes`), отсутствие начала соединения
(`unnamedWithoutStartBytes`) и начало без имени (`unnamedAtStartBytes`).
Их сумма вместе с `baselineNamedBytes` равна `bytes` даже при успешном
добавлении TLS. Для каждого транспорта проверяйте это соотношение отдельно.

Для проверки нагрузки сопоставьте одинаковые интервалы счётчиков ожидания
ввода-вывода, чтения и записи устройства, повторной загрузки страниц и
доступной памяти до опыта и во время него. Счётчик ожидания сам по себе
не указывает на устройство или процесс. При ошибке ext4 действуют
[ограничения диагностики USB](usb-read-diagnostics.md).

## English

The trial compares the same observed v3 byte deltas with and without
additional TCP name evidence. There is one accounting writer. The optional
reader runs inside the existing conntrack process and gives the kernel
event socket priority. Its private journal is published after the ordinary
handoff. DNS, routing, logs, Console and the production database are unchanged.

The TCP filter accepts TLS openings and narrowly scoped continuations.
A match needs a kernel start, the complete original tuple, a stable lease,
the same connection generation and a name within three seconds of birth.
The private journal carries the name, timing and derived stream identifiers.
Frames, URLs, MAC addresses and client ports are excluded. Reject incomplete
batches, tuple reuse, conflicting names and ECH. Stop following a stream
across a gap. Policy intent and measured egress remain separate.

Starting requires 180 MiB available after the existing reader loads, load
at most 6 and measured I/O wait below 10%. Admission and pressure checks
apply to each slot. RSS above 32 MiB, sustained pressure, kernel loss,
storage errors or disabled observers prevent a successful sample. The job
is bounded to 24 five-minute slots with at most 4096 packets, 512 events
and 256 KiB of private output per slot. The plan expires independently
of the control computer. A reboot clears the plan and all RAM evidence.

### Optional connection snapshot

Check the build tags of the actual serving executable. A separately
installed binary can have different features. No API is enabled by the
trial. An approved, existing authenticated loopback API can supply a
single bounded snapshot after the normal handoff when memory and time
allow. The optional private `clash.json` in the plan directory contains
a numeric loopback `host`, integer `port` and absolute `token_file` path.
Both files must be owner-only. Keep them out of source control. The API
is a management surface. Never expose it to LAN or WAN for this trial.
A snapshot misses short flows and its creation time may lag the SYN.
API-only names stay diagnostic because origin and ECH are ambiguous.

Reproduce the serving build with the
[module recipe](../../ghostroute-health-monitor/docs/egress-qualification.md).
Check its SHA-256 against the service pin. Preserve the toolchain, module
replacements, patches and linker flags. Add only `with_clash_api` to a
separate lab build. In an isolated network run the synthetic loopback
test with an ephemeral token. It checks access control, visible TLS names
and removal of closed connections. Production coverage needs a separate
measurement.

### Full-VPS UDP name check

The [adapter](../router/lan-clash-names.py) provides an opt-in
`probe_selected_udp(config_path, leases, now)` for one read of an existing
loopback API. Supply the nonempty dictionary of current leases from
`read_leases` and Unix time in seconds. Use
`selected_udp_summary(payload, leases, now)` to inspect a snapshot already
in memory. Both return counts only. There is no scheduled invocation and
`fetch` still returns only TCP rows.

`eligible` counts unique address, port and transport tuples on the selected
TPROXY inbound for leased clients using UDP to the standard HTTPS port.
Each tuple belongs to one group. `with_name` requires a valid name and
tracker timestamp. `ambiguous` includes all duplicates, even if the names
agree. `unusable` covers missing or invalid names or times. Zero counts
denote an empty selection. `None` means the snapshot was unavailable.

In an isolated network send a plain datagram and a QUIC connection with
a known test name through the same fixture inbound in separate trials.
Expect `unusable=1` for the first and `with_name=1` for the second. An
unrelated lease must yield `eligible=0` for both. Do not add successive
snapshots of a long flow. A tracker name cannot prove the application,
the original name under ECH or byte coverage. Keep the counts out of
traffic facts, TCP results and Console until independent evidence links
the name to a specific connection and its start.

### Reading the report

* `all.baselineNamedPct` and `all.candidateNamedPct` have identical
  denominators across paired slots. `addedNamedBytes` counts newly
  attributed bytes once. No API byte counter is used.
* `all.conservativeNamedPct` removes `conflictingNamedBytes` from the
  additive numerator while retaining those bytes in the denominator.
  Only independently witnessed TLS evidence on the same connection can
  contradict a baseline name. Disagreement alone does not establish
  which service the client used.
* `sharedDnsConfirmedBytes` requires a validated birth-time DNS candidate
  and independent TLS on the exact stream. It remains separate from the
  coverage gain. `dnsConflictBytes` and missing starts are reported.
* `dnsComparison` counts deltas and bytes with verified DNS and independent
  TLS on the same connection. It also counts disagreements. A long flow
  may contribute several deltas. Reconcile each breakdown separately with
  `dnsComparison.all`. Conflicting names within a fact or its DNS proof
  leave the bytes unnamed and ineligible for comparison. A valid baseline
  name can separately disagree with independent TLS.
  DNS age at connection birth uses upper bounds of
  10, 60 and 600 seconds in `byAgeAtBirth`. This measures elapsed time,
  independent of TTL. `byProofType` separates pinned, exact client IP
  and connection start evidence. `byNameRelation` checks exact match,
  common client app, ancestor or descendant, then other differences.
  Only exact names count as domain agreement.
* Unnamed baseline bytes fall into four disjoint groups in priority order.
  `sharedDnsBytes` covers shared answers, `rejectedNameBytes` covers failed
  attribution checks, `unnamedWithoutStartBytes` lacks a start and
  `unnamedAtStartBytes` has a start without a name. Their sum plus
  `baselineNamedBytes` equals `bytes` for each transport even when TLS
  adds a name.
* Verify `slots`, `completeSlots`, `pairedSlots` and `verifiedHandoffSlots`
  against the plan. A receipt belongs to the following poll. A missing
  receipt leaves only diagnostic evidence. Missing samples and rejected
  handoffs have separate reasons. Wait for normal VPS publication before
  interpreting a gap. Keep comparison windows within one local calendar
  day when the production importer uses the current day.
* Compare [quiet and active use separately](traffic-intelligence-v2.md#observation-context).
  No automatic promotion or change to the domain coverage target occurs.
* Match I/O wait to device reads and writes, page refaults and available
  memory over the same intervals before and during the trial. I/O wait
  alone cannot identify a device or process. Follow the
  [USB diagnostic limits](usb-read-diagnostics.md) on any ext4 error.

## Commands

Run the offline checks first. Set `SING_BOX_TEST_BINARY` to a verified lab
binary (1.14.4 or 1.14.7-ghr-strict with `with_clash_api`) to include the
authenticated loopback fixture on the matching architecture.

```sh
./tests/run-traffic.sh --tcp-shadow
./tests/run-traffic.sh --accounting
./tests/run-traffic.sh --dns
./tests/run-traffic.sh --intelligence
```

With a reviewed deployment, install the two optional helpers
`lan-clash-names.py`, `lan-tcp-shadow.py` next to `lan-flow-events.py`
on internal flash, then the event reader last. Keep the existing guarded
DNS reader and `lan-flow-hosts.py`. Check the hashes, channel health,
independent storage and stable filesystem error count. Use an operator
session. Leave the restricted Console key and allowlist intact.

```sh
# Router. Supply the previously verified error count, never a fresh unchecked value.
/opt/bin/python3 -I -S -B /jffs/scripts/lan-tcp-shadow.py arm 24 "$verified_errors"
# Early stop only, in the existing private trial directory.
# touch /tmp/ghostroute-tcp-shadow/stop
```

Capture the following router command over the trusted operator transport
with stdout redirected to a private file, never to the terminal. Use a
fresh directory, mode 0600 for the file and a non-interactive session.
Export after the next receipt and retain a copy until verification.

```sh
/opt/bin/python3 -I -S -B /jffs/scripts/lan-tcp-shadow.py export
```

Run on the VPS after the corresponding v3 polls have arrived.

```sh
node modules/traffic-intelligence/bin/tcp-shadow.mjs "$database" "$private_journal"
```

Keep only the aggregate comparison after review. Remove the trial journal
and any trial-only configuration from private storage. For rollback stop
the trial, verify the installed hashes, restore the previous event reader
first, then remove only the two matching optional helpers. The ordinary
sampler, cron, proxy configuration and counters need no reset.
