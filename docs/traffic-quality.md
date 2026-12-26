# Traffic quality and release checks

GhostRoute measures byte volume and labels sampled connections separately.
A high match rate says how much observed traffic has evidence for a name.
It does not prove that the sampler saw every byte on the network.

[Traffic Intelligence](traffic-types.md) calculates name and type coverage
from a common set of observations. Its Console card is diagnostic only.

[Bounded v2 comparison](../modules/traffic-observatory/docs/traffic-intelligence-v2.md#english) ·
[Сравнение источников имён и критерии приёмки](../modules/traffic-observatory/docs/traffic-intelligence-v2.md#русский).
Keep missing flow polls, optional reader skips and unverified names separate.
Network ownership contributes zero bytes to verified names or catalog apps.
Пропуск опроса, остановка дополнительного сборщика и отсутствие имени
учитываются отдельно. Владелец сети не добавляет байты в H или A.

[Критерии на русском](traffic-types.md#русский)

## Measurement contract

The [reader](../modules/traffic-observatory/docs/traffic-observability.md#cron-traffic-evidence)
observes conntrack counters and DNS logs in bounded RAM windows. The
[report](../modules/traffic-observatory/bin/traffic-facts) links observed flow
bytes to DNS answers. The [catalog](../modules/traffic-intelligence/lib/app-family.mjs)
matches a name to an application family. Console prepares rankings from the
result. A label never creates additional traffic.

Use a single `traffic-facts --json today --with-evidence` report. The live
check obtains it from the router with local report and time overrides
disabled. The [coverage diagnostic](../modules/traffic-intelligence/README.md#traffic-coverage)
also accepts an existing report for investigation. Offline examples and
replays alone cannot approve a release.

| Quantity | Population |
| --- | --- |
| F | Unique measured LAN flow bytes from both event and snapshot sources, including detail covered by device counters |
| D | Bytes in F with an eligible name backed by a DNS answer from the same client for the destination IP |
| H | Identified flow bytes from D or a verified connection host, counting a matching pair just once |
| A | Bytes in H matched to a client-facing catalog entry |
| C | App-only consensus bytes among otherwise unnamed flows |
| DNS coverage | D / F, reported independently and flagged below 80% |
| Destination coverage | H / F ≥ 45%, with a target of 60% |
| Application coverage | A / H ≥ 80% |
| End-to-end app coverage | (A + C) / F. Meeting both minima guarantees at least 36% end to end (45% × 80%) |

The release check reports the destination minimum in `minimumPct` and the
target in `targetPct`. Between 45% inclusive and 60% exclusive, the first
stage passes with `destinations_below_target`. At 60% or higher
`destinationsTargetMet` is true. The separate `appsMinimumPct` and
`dnsTargetPct` are both 80%. DNS alone is advisory. Overall app coverage
above 35% can trigger a review of a pilot. Release requires both minima
and all evidence and stability checks.

A device or tunnel counter may already include a flow. Never add those totals
to F. DNS popularity, provider guesses and residual allocations supply no
measured bytes. Background services keep their flow bytes and any verified
name. They contribute no client app bytes, even if a broad catalog suffix
matches a known vendor. An ambiguous address can contribute to C only when every
eligible same-client candidate maps to the same family. C cannot lift either
release ratio. Unknown traffic stays in F.

The gate compares integer byte sums before rounding. With 10,000 observed
bytes, 4,281 named and 3,425 of those assigned to apps meet both minima.
At 4,280 named bytes the first stage fails. With 4,281 named but only 3,424
assigned to apps the second stage fails.

### Compare TCP and UDP

`coverage.byTransport` separates TCP, UDP and other measured flows. For
each group, `flowBytes`, `identifiedBytes` and `identifiedCatalogBytes`
are its shares of F, H and A in bytes. Sum each column to recover the
network totals. The percentages `identifiedPct` and `ofIdentifiedPct`
use that group's bytes and identified bytes respectively. An empty
denominator gives `null`. The existing `unidentified.byTransport` counts
only the remaining unnamed bytes. The release check uses all transports.

### Сравнение TCP и UDP

`coverage.byTransport` показывает объём TCP, UDP и остальных потоков.
В каждой группе `flowBytes` содержит все байты, `identifiedBytes` —
байты с подтверждённым именем, `identifiedCatalogBytes` — байты с именем
и приложением. Суммы по трём группам дают F, H и A. `identifiedPct`
считается от объёма группы, `ofIdentifiedPct` — от байтов с именем внутри
группы. При нулевом знаменателе результат равен `null`.
`unidentified.byTransport` по-прежнему содержит только остаток без имени.
Для допуска учитывают все протоколы вместе.

### Measuring selected LAN clients separately

The [Channel A source policy](channel-a-selected-full-vps.md) can send a
selected device's internet traffic through the managed egress. No client
installation is needed to measure this group. In the coverage report,
`selectedFullVps.flowBytes` and `ofAllPct` describe the subset of measured
bytes with that policy. `udpBytes`, `identifiedBytes` and
`unidentifiedUdpBytes` describe overlapping subsets. Keep each byte in the
network total exactly once.

The fact and its raw sample must agree on the client, transport and
`ipset` / `selected_full_vps` / `GR_A_FULL_VPS` evidence. A domain-based
VPS route or a remote profile alone does not qualify. If the records cannot
establish source policy, the report returns `null`. Do not project current
membership onto historical flows. The policy describes routing intent.
It cannot establish the actual outbound, a destination name or an app.

### Отдельный учёт выбранных устройств LAN

Для [режима полного выхода через VPS](channel-a-selected-full-vps.md)
установка на клиенте не нужна. В отчёте о покрытии
`selectedFullVps.flowBytes` показывает объём с этой политикой,
`ofAllPct` — его долю от всего измеренного трафика.
Внутри группы `udpBytes` показывает объём UDP, `identifiedBytes` —
объём с подтверждённым именем, `unidentifiedUdpBytes` — UDP без имени.
Эти величины могут пересекаться. В общей сумме каждый байт остаётся
учтённым один раз.

В факте и исходном наблюдении должны совпадать клиент, транспорт и
признаки `ipset` / `selected_full_vps` / `GR_A_FULL_VPS`. Обычное правило
по домену и удалённый профиль сами по себе не входят в эту группу.
Если политику по источнику установить нельзя, отчёт возвращает `null`.
Текущий состав набора нельзя переносить на прошлые интервалы. Политика
задаёт ожидаемый маршрут. Для подтверждения фактического выхода, имени
или приложения нужны отдельные данные.

### UDP to many peers during STUN lookups

`unidentified.udp.stunFanout` helps explain why a busy client can have
few matching DNS answers. For one channel, client key, client IP and poll,
count distinct destination IPs in unnamed UDP without a successful
same-client DNS answer in the report. At 32 or more addresses, look for a
DNS query from that client in the preceding five minutes, including the
poll time and excluding the lower boundary. The first DNS label must be
`stun` or `stun` followed by digits. Both A and AAAA queries can provide
this context.

`bytes` counts those unnamed UDP bytes in matching groups. `clientPolls`
counts the groups. Missing DNS evidence yields `null`. Zero matches can
also mean that the DNS log was incomplete. These bytes already belong to
`noClientAnswerBytes`. Keep them in F and leave H and A unchanged.
The threshold is a diagnostic choice. A nearby query cannot prove that
every connection used STUN or identify a viewer, media player or site.
Compare two intervals on the same device before and during the activity.
Check the browser process separately if available.

A verified name for a [shared STUN server](https://webrtc.org/getting-started/peer-connections)
can identify the destination. It cannot establish which client app used
the server. The catalog excludes the public Google STUN pool from app
credit for direct names, connection hosts and shared DNS consensus.

### UDP ко многим адресам во время запросов STUN

`unidentified.udp.stunFanout` помогает разобрать нагрузку, когда у
одного устройства много соединений без доменного имени. Для каждого
канала, ключа клиента, IP клиента и момента опроса считаем разные
IP назначения среди UDP без имени и без успешного ответа DNS этому
клиенту во всём отчёте. При 32 и более адресах проверяем, был ли с IP
клиента за последние пять минут запрос DNS с первой меткой `stun`
или `stun` с цифрами. Учитываем запросы A и AAAA. Момент опроса
входит в окно, его нижняя граница исключена.

`bytes` показывает объём такого UDP в подходящих группах, `clientPolls`
показывает число групп. Если данных DNS нет, результат равен `null`.
Нулевой результат возможен при неполном журнале. Этот объём уже есть
в `noClientAnswerBytes` и остаётся в F. Показатели H и A сохраняются.
Порог 32 выбран для диагностики. По совпадению во времени нельзя доказать
использование STUN в каждом соединении, определить сайт или приложение.
Для проверки сравните интервалы до и во время просмотра на одном устройстве.
По возможности отдельно сверьте счётчики процесса браузера.

Подтверждённое имя [общедоступного сервера STUN](https://webrtc.org/getting-started/peer-connections)
учитывается в покрытии имён. Им пользуются разные программы. Поэтому
каталог исключает публичные серверы STUN Google из зачёта приложений
по DNS, имени из соединения и совпадению семейства у нескольких имён.

### Repeated unnamed UDP streams

The private VPS snapshot can include `intelligence.udpServices.behavior`
when the [UDP diagnostic](traffic-types.md#udp-service-estimates-on-the-vps)
is available. A stream needs a verified start, a stable channel, client and endpoint,
and two eligible polls at least 300 seconds apart inside the selected window.
Named streams, conflicts, duplicates and multi-connection groups stay out.
The field is absent if no stream qualifies.

- `streams`, `samples`, `bytes`, `upBytes` and `downBytes` cover these streams.
  `twoWayStreams` exchanged bytes both ways in every poll. `oneWayStreams`
  carried bytes only one way throughout. `mixedStreams` covers the rest.
- `maxSpanSeconds` is the longest observed gap from first to last sample.
  `peakPollStreams` counts the most qualifying streams to one endpoint from
  the same client and channel in a single poll. Neither proves continuous activity or
  simultaneous open sockets.
- `streamIntervals` counts nonempty five-minute UTC buckets per stream,
  summed across streams. `dominantIntervalBytes` adds each stream's busiest
  bucket once. Divide by `bytes` to see how concentrated the transfers were.

These low-confidence patterns overlap the existing service and unknown totals.
Do not add them to those totals. They cannot establish a call, streaming,
background job or VPN and grant no name, app or traffic-type credit.

### Повторные потоки UDP без имени

Закрытая сводка VPS может содержать `intelligence.udpServices.behavior`, если
доступна [диагностика UDP](traffic-types.md#оценка-udp-сервисов-на-vps).
Нужны подтверждённое начало потока, постоянные канал, клиент, адрес и порт назначения
и два подходящих опроса с разницей от 300 секунд внутри выбранного окна.
Именованные потоки, противоречия, повторы и группы соединений исключены.
Если подходящих потоков нет, поле отсутствует.

- `streams`, `samples`, `bytes`, `upBytes` и `downBytes` показывают число
  потоков, измерения, общий объём, отправку и приём. В `twoWayStreams`
  обмен двусторонний в каждом опросе, в `oneWayStreams` направление одно
  на всём отрезке. Остальные потоки входят в `mixedStreams`.
- `maxSpanSeconds` показывает наибольшее время между первым и последним
  измерениями потока. `peakPollStreams` показывает максимум потоков одного
  клиента и канала к одному назначению за опрос. Эти показатели не доказывают
  непрерывность обмена или одновременное открытие соединений.
- `streamIntervals` суммирует число непустых пятиминутных интервалов UTC
  каждого потока. `dominantIntervalBytes` суммирует по одному крупнейшему
  интервалу каждого потока. Разделите эту сумму на `bytes`, чтобы оценить
  концентрацию нагрузки.

Это оценка с низкой уверенностью. Объём уже входит в оценки сервисов
или неизвестный трафик. Не прибавляйте его повторно. По этим признакам
нельзя подтвердить звонок, стриминг, фоновую передачу или VPN. Они не влияют
на покрытие имён, приложений и типов трафика.

### Possible P2P video and WebRTC

`possibleP2pVideo` is a low-confidence subset of `stunFanout`. A call,
a game or file sharing can look similar. Require two consecutive qualifying
polls for the same channel, client key and client IP, 270–330 seconds apart.
Each poll needs its own STUN DNS query in the five-minute window, strictly
after the previous poll. Of the 32 or more destinations, at least four must
carry eligible traffic totalling at least 1 MiB per poll. Count only unnamed,
bidirectional UDP flows of at least 64 KiB each with matching observed
conntrack deltas. Exclude background services and duplicate evidence.

`bytes`, `upBytes`, `downBytes`, `ofAllPct` and `clientPolls` count each
qualifying observation once, including in longer runs. Missing flow or DNS
evidence yields `null`. The bytes stay in F. This diagnostic grants no name,
app credit or release approval.

For a local cross-check, save a short **rtcstats dump** from
`chrome://webrtc-internals` during playback. Close the diagnostics tab.
Use the [Chromium format 3 export](https://raw.githubusercontent.com/chromium/chromium/main/content/browser/webrtc/resources/dump_creator.js)
as plain text or gzip. Keep it with a concurrent v3 report from
`traffic-facts --json today --with-evidence` and a private scope file in a
restricted, ignored directory. The scope specifies the device's LAN IP and
the canonical HTTPS origin of the frame that created the connection.
The dump can contain other tabs, network addresses and credentials.
Keep all inputs local and remove them when finished.

```json
{"clientIp":"192.0.2.7","origin":"https://player.example.invalid"}
```

```sh
node modules/traffic-intelligence/bin/traffic-webrtc.mjs \
  "$private/rtcstats_dump.gz" "$private/scope.json" < "$private/facts.json"
```

Two successive samples of the same [selected ICE pair](https://www.w3.org/TR/webrtc-stats/#dom-rtctransportstats-selectedcandidatepairid)
must fit one five-minute poll and be at most ten seconds apart. Match
the client and the remote UDP address and port. Skip relays, ambiguous
flows, resets and deltas above either directional flow counter.
`client_ip_tuple_time` includes a local IP match. A hidden local IP lowers
confidence to `operator_scope_tuple_time`. A null result for confidence
means no qualifying match. Keep [browser payload](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-bytessent)
in `browserPayloadBytes` separate from whole flow counters in
`routerFlowBytes`. A short match cannot establish the content of a
five-minute flow or the source of a previous hour.

### Возможное P2P-видео и проверка WebRTC

`possibleP2pVideo` выделяет часть `stunFanout` с низкой уверенностью.
Так же могут выглядеть звонок, игра или обмен файлами. Нужны два соседних
опроса с интервалом 270–330 секунд для одного канала, ключа и IP клиента.
В каждом пятиминутном окне нужен отдельный запрос DNS к STUN строго после
предыдущего опроса. Из 32 и более адресов хотя бы четыре должны участвовать
в подходящих передачах общим объёмом от 1 МиБ за опрос. Учитываются
двусторонние потоки UDP без имени от 64 КиБ каждый с подтверждёнными
дельтами conntrack. Фоновые службы и дубли исключаются.

`bytes`, `upBytes`, `downBytes`, `ofAllPct` и `clientPolls` учитывают
каждое наблюдение один раз, даже в длинной серии. Если нет исходных данных
по потокам или DNS, результат равен `null`. Объём остаётся в F. Названия,
зачёт приложений и решение о выпуске сохраняются.

Для сверки во время просмотра сохраните короткую выгрузку **rtcstats dump**
из `chrome://webrtc-internals` и закройте вкладку диагностики. Нужны формат
3 Chromium (текст или gzip), отчёт `traffic-facts --json today --with-evidence`
за тот же период и файл `scope.json` по примеру выше. Укажите адрес устройства
в LAN и точный HTTPS origin фрейма, открывшего соединение, без пути и
параметров. Команда выше работает локально. Выгрузка может содержать адреса,
данные других вкладок и ключи доступа. Храните исходные файлы в закрытом
каталоге вне Git и удалите после проверки.

Два соседних замера одной выбранной пары ICE должны попасть в один
пятиминутный интервал с разницей до десяти секунд. Сверяются клиент,
удалённый адрес и порт UDP. Пропускаются ретрансляторы, неоднозначные
совпадения, сбросы и превышение счётчика в любом направлении.
`client_ip_tuple_time` означает, что локальный адрес совпал. Если он скрыт,
оценка ниже и используется `operator_scope_tuple_time`. При отсутствии
совпадений уверенность равна `null`. Полезная нагрузка браузера
`browserPayloadBytes` и полные счётчики потоков `routerFlowBytes` показаны
раздельно. Складывать их нельзя. Короткий замер не доказывает содержание
всего потока за пять минут или источник трафика за прошлый час.

### Can the existing DNS answers close the gap?

For a populated nine-poll check, `destinationGap.missingBytes` is the
additional number of named bytes needed to reach the minimum. The check
rounds the required count up to a whole byte. `upperBoundBytes` subtracts
only unnamed UDP bytes without a successful answer for the same client and
destination anywhere in the supplied report. This generous estimate assumes
every other byte could be named, even when an answer was late or shared.

If `needsNewEvidence` is true, changing the DNS correlation window alone
cannot reach the minimum on these data. Look for independent evidence on
the largest unidentified flows before repeating the pilot. A false value
does not guarantee enough usable answers. Both estimates are null when
the count of bytes without an answer is unavailable. The estimates never
change coverage or the release decision.

### Хватит ли уже собранных ответов DNS?

В проверке по девяти опросам с трафиком `destinationGap.missingBytes`
показывает, скольким байтам ещё нужно подтвердить имя до минимального
порога. Требуемое число байтов округляется вверх. Для оценки
`upperBoundBytes` из общего объёма вычитаются только безымянные байты UDP,
для которых во всём отчёте нет успешного ответа DNS тому же клиенту
с тем же адресом назначения. Оценка допускает, что имя найдётся для всех
остальных байтов, даже если ответ пришёл поздно или подходит нескольким именам.

При `needsNewEvidence=true` одного изменения окна сопоставления DNS
для этих данных недостаточно. Перед повтором замера стоит найти независимый
источник подтверждения для крупнейших безымянных потоков. Значение `false`
не гарантирует, что пригодных ответов хватит. Если число байтов без ответа
неизвестно, оба поля с оценкой равны `null`. Эти расчёты не меняют долю
распознанного трафика и решение о выпуске.

The release check follows the sample ID, client, address and connection time.
DNS proof needs an original timestamp within ten minutes before the observation
or verified start. A legacy start alone is usable for up to an hour. An
uninterrupted stream can retain the original DNS descriptor after the source
journal rotates. Its link remains medium confidence and creates no new DNS
query. A separate connection host must match the same single client stream
within three seconds of its creation. These are correlation windows.
A group of multiple connections cannot borrow one DNS answer. When a
supplied start is invalid or an old start has expired, a later lookup
cannot rename that flow. A refresh of the same name after connection
start cannot replace the original proof or upgrade its confidence.
A legacy single connection with no start field
can still use the observation-time window. This weaker correlation can
be wrong if the address has been reused. For app-only consensus, recheck
all candidate A records against the same client, address and time. A
pinned shared set must also match its original digest. Exclude an
unverified label while retaining every byte.
Reporting a DNS label, a connection host or a likely application does not
establish user intent.

## One hour from the regular collector

When a RAM trial stops, keep its stop reason and accepted minutes. A
separate diagnostic can use the regular five-minute observations. Set
`HOUR_START` to an actual scheduled boundary with seconds and a zone,
for example `2026-03-16T07:41:00Z`. Use a single v3 export containing
both endpoints. The Node command runs on the control computer.

```sh
modules/traffic-observatory/bin/traffic-facts --json today --with-evidence |
  node modules/traffic-intelligence/bin/traffic-coverage.mjs --hour "$HOUR_START"
```

The check requires 13 polls on the chosen grid. Allow 30 seconds of
jitter per boundary, between consecutive polls and over the full span.
Only the 12 increments after the first poll enter the totals. Check
`startUtc`, `endUtc`, `durationSeconds`, `up`, `down` and `coverage`.
A gap, duplicate sample ID, mismatched anchor or known row limit rejects
the interval. No shorter period is substituted. `diagnosticOnly` leaves
the separate nine-poll release check unchanged.

### Час по данным штатного сборщика

Если защита остановила процесс в RAM, сохраните его отчёт и причину
остановки. Для отдельного расчёта на компьютере укажите в `HOUR_START`
время первого опроса с секундами и часовым поясом. В одной выгрузке v3
должны быть обе границы часа. Используйте команду выше.

Нужны 13 последовательных опросов. Первый задаёт границу, в итог входят
12 следующих приращений. Допустимое отклонение каждой границы, шага
и длительности всего часа составляет 30 секунд. Проверьте фактическое
время начала и конца, длительность, оба направления и доли байтов с
подтверждённым именем и приложением. При пропуске, дубле идентификатора,
несогласованной начальной точке или достижении лимита строк команда
отклонит период. Такой час не заполняет пропуски пилота в RAM и не
заменяет проверку допуска в продакшен по девяти опросам.

### Independent controls

For an offline comparison of a completed RAM trial, pass the private before
and after receipts to `node modules/traffic-intelligence/bin/ram-compare.mjs`
and pipe the corresponding v3 report with evidence to standard input.
Overlapping measurements stay separate. This does not grant release.

## Comparing candidate evidence

A connection can retain a set of two to 32 distinct DNS names and their ages
at connection start, within 384 bytes. The digest covers the client, remote
endpoint, transport, stream key, start and exact descriptor. Recheck the
digest, candidate order, time bounds and surviving answers on read. A
conflicting name or malformed list leaves those bytes unmatched. A retained
set can contribute only to C. It creates no additional DNS queries.

The host reader can join bounded, contiguous segments and records of one
TLS ClientHello within three seconds. A gap or conflict cannot supply a host.
Existing proxy evidence is restricted to the same connection. Never raise
logging levels or alter live routing to improve this score.

Use the [RAM-only router lab](../modules/traffic-observatory/docs/traffic-lab.md)
to compare firmware labels and short UDP classifier observations. Its
protocol counts cannot lift D, H, A or C. The production quality check
continues to read the normal v3 stream independently.

The [five pilot checks](../modules/traffic-observatory/docs/traffic-lab.md#five-checks-for-the-pilot)
compare paired acceleration counters, client linkage, protocol labels, H/F
and (A + C)/F. They have separate byte populations. Passing an individual
comparison never overrides this release check or proves independent total
volume. Private on-host process hints remain outside the five measurements.

The [client day report](../modules/traffic-observatory/docs/traffic-lab.md#client-intervals-in-ram)
checks a second population. Only validated connection generations and matching
leases contribute to its totals. Read the actual seconds and event intervals
alongside its DNS, host and app percentages. Missing intervals cannot be
extrapolated. The compact day of short acceleration probes has a separate
slot count. Neither report changes production release decisions.

Check [publication continuity](../modules/traffic-observatory/docs/traffic-lab.md#sampling-continuity)
independently. The daily target needs at least 286 of 288 ledger publications.
Compare full, partial and missing event intervals separately. A measured
counter pair can survive a missing event batch. New UDP protocol and service
diagnostics count verified connections and cannot increase byte coverage.

Use `traffic-lab continuity --intervals` to check measured time against the
same daily target. Each missing snapshot can also cost the following delta.
A fresh replacement baseline cannot validate a stale interval. Retain the
[private aggregate and deployment revision](../modules/traffic-observatory/docs/traffic-lab.md#recording-and-comparing-pilots)
for each trial. Compare byte-weighted results on disjoint windows and keep
the current production revision if evidence is insufficient. Shared-address
app consensus excludes background names even when they match the same vendor.

## Validating accuracy

Coverage is the portion of bytes given a label. Precision requires a known
answer. The controlled fixtures in `tests/test-traffic-streams.mjs` check
expected clients, domains, classes and negative examples. The byte fixtures
compare the sampler with independent expected directional counters. Require
exact equality and zero false assignments in those fixtures. Include a shared
display name, two equal concurrent transfers, a rotated DNS answer, a conflict
and a connection closing between polls.

The common-address fixture covers four simultaneous clients across nine
polls. It checks each client, transfer direction, destination and app against
a fixed reference. One client has only a lookup after the connection starts.
The other clients cannot lend it a name. All 36 transfers must remain in
the result and the coverage gate must still fail when too many bytes are
unknown. Start hints older than an hour without a retained descriptor
remain unnamed even if an old journal line is still available.

For a field trial, keep the same scope, collection dates and client set. Compare
the candidate and the baseline on the same captured counter increments.
Separately compare against independent directional reference counters for
controlled transfers. Collect representative daytime and overnight intervals.
For a daily or weekly summary sum numerator and denominator across disjoint
polls, never average percentages or add overlapping nine-poll checks. Retain
only private aggregates on the control machine. Use the
[read-only Console history report](../modules/ghostroute-console/docs/traffic-coverage-history.md)
for daily and weekly ratios over retained facts. A retention warning can
mean that a week is only partially observed. Inspect missing polls and
per-client outliers alongside the weighted total. A good short window cannot
certify precision for arbitrary encrypted traffic.

## Release decision

[Release Quality](release-quality.md) · [Качество релиза](release-quality-ru.md).
The live command checks the VPS reader fingerprint and the nine sampler
receipts together with the byte thresholds. For the installed worker, also
check the activation revision and the first independent window. Always obtain
manual approval for a catalog update, including when both ratios pass.

Run from a trusted checkout with the Console Node runtime and Ruby.

```sh
./tests/run-traffic.sh --all
./tests/run-traffic.sh --quality
```

The first command runs local groups and never invokes the live check.
The second reads the latest nine nonempty five-minute polls from the
current day. Three consecutive blocks of three polls must each contain
at least 10 MiB. The checks allow 30 seconds of poll jitter and clock skew.
Both the generated report and the latest observation must be fresh within
ten minutes. A poll at the legacy 1,200-row ceiling or at or above 2,400
rows may be incomplete. The check conservatively rejects an exact hit on
either limit because a RAM window can span two sampler versions. Smaller
test overrides are for fixtures only. Also check each sampler status for
clipping and overload. A missing row cannot prove that a transfer was idle.
An input overflow publishes no partial poll. Check for `input_capped` and
the subsequent baseline reset even if the previous nine polls are still
fresh. Once new flow rows arrive the gap invalidates the rolling window.
A quiet window or the first polls after midnight may have insufficient
evidence. The gate never falls back to a previous, busier window.

| Status | Meaning | Action |
| --- | --- | --- |
| `invalid` | Faulty schema, broken row identity, duplicate sample, missing fact or inconsistent byte totals | Hold and verify the source and importer |
| `insufficient` | Missing, stale, future, saturated or low-volume window | Hold and inspect sampler status and the next complete window |
| `below_minimum` | H/F is below 45% or A/H is below 80% | Hold and investigate the failing stage |
| `unavailable` | Missing sampler receipts or unknown reader revision | Check reader compatibility and the latest complete publication |
| `pass` | Arithmetic, observation window and both minima passed | Continue with the normal release checks |

Only `pass` returns zero. A reader, network or parsing error also stops
the check. The command performs no deployment. Run this check alongside the
[local test groups](../tests/README.md#traffic-layer-gates) and the existing
channel preflight, release and rollback procedures. An untested change to
DNS delivery cannot be inferred to work from a successful catalog replay.
Use a contemporaneous candidate observation when changing the collector.
Repeat the check after a release and compare the same measurement scope.

The gate checks that every selected positive flow sample has one fact,
that each fact and sample agree on their conntrack source, connection count
and observed allocation, that upload plus download and all route components
independently equal its total, and that both directional values match the raw observation.
A correct sum cannot detect an omitted connection. Review sampler
status, lost event batches, log rotation, hardware offload and client
counters separately. The report does not include every router status file.

## Candidate observation and rollback

1. Keep the candidate sampler, baseline and runtime markers in a separate,
   private RAM directory. Test the metadata filters before opening an
   observation window. Share only the read-only DNS log as an input.
   The production scheduler and forwarding rules remain under their owners.
2. Establish the initial connection baseline. Keep the same observer version
   and capture at least nine subsequent five-minute intervals. Inspect the
   status of every interval for overload, read errors and clipped data.
   A five-minute sampler cannot retroactively identify every flow that was
   open at the beginning of a trial.
3. On the trusted control host, read the isolated facts with the same v3
   reader and quality check. Compare the same sample IDs and directional
   counts with optional name evidence omitted. Document the two weighted
   ratios and their denominators. A comparison replay is diagnostic only.
4. Stop the temporary observers at their interval boundary. Remove only
   their private RAM directory. A failed gate leaves the running release
   in place. A passing gate still requires the protected channel checks
   and the [Console runbook](../modules/ghostroute-console/docs/operator-runbook.md).
5. To revert an installed version, follow the
   [accounting hook rollback](../modules/traffic-observatory/docs/traffic-observability.md#lan-accounting-maintenance)
   first if the new accounting owner was enabled. Restore plain resolver
   logging before downgrading DNS readers. Revert the release with
   `git revert <release-commit>`, run the relevant local groups, then apply
   the reviewed previous owners and Console. Verify counters, channel health
   and public delivery. Leave the historical data and additive columns intact.

## Investigating a failed stage

1. **DNS.** Compare `exactClientBytes`, `connectionStartBytes`, `sharedBytes`
   and `noAnswerInReportBytes`. A missing answer can result from clipping,
   cache reuse, a different resolver or an address used without DNS.
   Compare `startEvidence.withStartPct` and `withoutStartPct` alongside their
   respective byte totals. A cold start or missing event handoff can leave
   a large share of volume without a connection start. A small population
   of newly observed connections may have a much higher match rate.
   Check the source before increasing the time window. A source change
   cannot recover an unrecorded transaction from historical counters.
   A DNS cursor reporting `backlog_pending` may be behind. Compare event
   timestamps after the [bounded catch-up](../modules/traffic-observatory/docs/traffic-observability.md#cron-traffic-evidence).
   For high UDP volume inspect [the anonymous UDP breakdown](../modules/traffic-intelligence/README.md#traffic-coverage).
   Verify the client against the current lease and private inventory before
   attributing a spike to a device. A routing policy alone cannot identify
   the source. Never remove a busy client from the release denominator.
   If `unidentified.udp.noClientAnswerBytes` alone exceeds 57.19% of all
   measured flow bytes, joining the same DNS replies again cannot reach
   45% domain coverage. Look for an independent connection host, missing
   collection windows or endpoint evidence. Count direct IP use even
   when no name is recoverable.
2. **Applications.** Review the heaviest unmatched names privately. Add
   verified service suffixes before broad provider rules. Test both a real
   suffix boundary and a misleading lookalike. Compare the old and new
   catalogs on the same report, then repeat on a different window.
3. **Totals.** Compare the same clients, interval, route and direction.
   Preserve gaps across counter resets. Check [source policy and transport](../modules/traffic-observatory/docs/traffic-observability.md#lan-connection-events)
   when a selected client shares a destination with a split-routing client.
   Locally intercepted traffic can bypass ordinary device counters. A shared
   IP does not establish a shared route. Check `lan_flow_counter_scope`
   and the [client measurements](../modules/ghostroute-console/docs/client-traffic.md).
   For an independent check, bracket two reads of long-lived connection
   counters with device snapshots for the same lease. Compare directional
   changes for unchanged tuples, discard resets and record time skew.
   Accelerated traffic may bypass forwarding hooks. The [Linux flowtable
   example](https://docs.kernel.org/networking/nf_flowtable.html) illustrates
   this mechanism. Firmware-specific acceleration flags alone cannot prove
   the cause. Never add overlapping totals or silently change forwarding. See the [Console runbook](../modules/ghostroute-console/docs/operator-runbook.md#when-dashboard-totals-change)
   for the difference between collection and publication.

## Design references

- [dnsmasq logging](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html)
  supports request identifiers and requester addresses. A tagged reply
  can establish a CNAME chain without guessing by adjacency.
- [DNS reply matching](https://www.rfc-editor.org/rfc/rfc5452.html#section-9.1)
  requires matching both peers and ports as well as the question and ID.
  The observer can associate a direct public DNS exchange with its client
  without changing which resolver the client uses. A matching exchange
  alone does not authenticate the content of a DNS answer.
- [Zeek DNS records](https://docs.zeek.org/en/current/reference/logs/dns.html)
  retain answers and TTLs. [Zeek connection records](https://docs.zeek.org/en/current/reference/logs/conn.html)
  distinguish application payload from IP bytes. GhostRoute caps a verified
  client answer at the shortest TTL on its alias chain and ten minutes.
- [QUIC v1 Initial protection](https://www.rfc-editor.org/rfc/rfc9001.html#section-5.2)
  and [the v2 changes](https://www.rfc-editor.org/rfc/rfc9369.html#section-3)
  define the public Initial format. The optional helper uses the native
  [OpenSSL EVP API](https://docs.openssl.org/3.0/man3/EVP_EncryptInit/)
  for header protection and tag verification. Validate against Appendix A.2
  of both RFCs. Split Initials must retain the same tuple, version and
  connection IDs. A visible server name is evidence for one connection.
  Neither an entire session nor the user's intent can be inferred from it.
- [HTTP/3 discovery](https://www.rfc-editor.org/rfc/rfc9114.html#section-3.1)
  allows alternative UDP ports. [RFC 9287](https://www.rfc-editor.org/rfc/rfc9287.html#section-3.1)
  allows the QUIC bit to vary. [ACK ranges](https://www.rfc-editor.org/rfc/rfc9000.html#section-19.3)
  can occur alongside handshake frames. Validate ranges before skipping them.
- [ICE](https://www.rfc-editor.org/rfc/rfc8445.html#section-2) can exchange
  IP addresses and ports directly. [STUN Binding](https://www.rfc-editor.org/rfc/rfc8489.html#section-5)
  can check connectivity without naming a destination. [nDPI](https://github.com/ntop/nDPI/blob/dev/src/lib/protocols/stun.c)
  distinguishes protocol detection from application classification.
  A STUN message or a DTLS record alone identifies neither the service
  nor its domain. Never extrapolate a short sample to an entire flow window.
- [Suricata EVE](https://docs.suricata.io/en/latest/output/eve/eve-json-format.html)
  ties events to a flow identifier. The DNS transaction and the subsequent
  data connection are separate flows. GhostRoute checks the client, address
  and time when joining them.
- [Cilium DNS cache handling](https://github.com/cilium/cilium/blob/main/Documentation/contributing/development/debugging.rst)
  checks whether expired address associations still have active connections.
  GhostRoute uses a similar distinction for observation only. A continuing
  flow keeps its own start evidence. A new flow needs independent evidence.
- [NatStream](https://github.com/FastNetMon/NatStream) provides a conntrack
  exporter comparison for full-width directional counters. [nDPI](https://github.com/ntop/nDPI)
  provides a separate protocol signal. Neither a protocol guess nor an
  IP range establishes a domain.
- [DNS over HTTPS](https://www.rfc-editor.org/rfc/rfc8484.html) and
  [Encrypted Client Hello](https://www.rfc-editor.org/rfc/rfc9849.html)
  can limit name visibility. The thresholds are local acceptance criteria.
  No external service receives observed addresses or names.
