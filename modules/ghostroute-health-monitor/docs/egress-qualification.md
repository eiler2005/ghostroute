# Egress qualification before a routing change

A backend is eligible for a client trial only after application-level tests
from the actual router succeed. An open TCP port, a certificate, a generic
TLS handshake or a healthy VPS process is insufficient. The qualification
command never selects a backend or changes a production route.

## Проверка группы в TLS-сеансе REALITY

В доверенном операторском checkout сначала проверить холодный аварийный
контроллер через `modules/routing-core/bin/emergency-egress status`. Затем
запускать по одной рабочей роли с общей блокировкой контроллера.

```bash
. modules/shared/lib/router-health-common.sh
router_health_load_env
router_ssh '/opt/bin/python3 -I -B - reality-out' \
  < modules/ghostroute-health-monitor/router/reality-kex-probe.py
```

Для проверки чувствительного выхода передать `sensitive-out`. Для отдельного
выхода D, если он настроен, передать `reality-out-d`. Проба копирует
выбранный рабочий outbound в отдельный временный процесс. Локальный TCP-релей
смотрит группу в итоговом `ServerHello` и не сохраняет байты сессии на диск.
Он использует существующий сервер назначения, явный SNI и учётные данные
выбранного outbound. Результат с успешным авторизованным HTTPS-запросом
характеризует этот запуск и путь. Политика допуска классической группы
проверяется отдельным отрицательным тестом. Если релей, транспорт или тестовый
сайт недоступны, результат не считается доказательством отказа от классики.
На роутере проба проверяет доступную память и заблокированные задачи до
запуска диагностического процесса. При `router-resource-pressure` сначала
восстановить нормальную работу накопителя и роутера, затем повторять пробу.
Для эксперимента с отказом добавить `--require-hybrid` после роли. В этом
режиме локальный релей передаёт серверский TLS-ответ только после распознания
конечного гибридного `ServerHello`. Классический ответ закрывает пробу.
Неполный ответ и запрос повторного согласования до истечения дедлайна также
не пропускаются. Сопоставлять отказ нужно с ненулевой наблюдаемой группой.
Эта опция действует в диагностике. Рабочий sing-box продолжает использовать
собственную политику согласования.
См. [план миграции](../../../docs/post-quantum-migration.md).

### Строгий REALITY в процессе sing-box

Для sing-box 1.14.7 есть [патч проверки итогового ServerHello](../../routing-core/patches/sing-box-1.14.7-require-reality-hybrid.patch).
Патч действует только на исходящий REALITY в процессе с
`GHOSTROUTE_REQUIRE_REALITY_HYBRID=1`. При согласовании другой группы или
отсутствии итогового ServerHello клиент закрывает соединение до его передачи
транспорту. Патч не меняет входы, доверенные ключи, настройки сертификатов или
выданные клиентские профили. Не заменяйте эту проверку настройкой предпочтения
групп или флагом фильтра диагностического реле.

Строгий вход Home REALITY требует двух дополнительных патчей, [sing-box](../../routing-core/patches/sing-box-1.14.7-require-home-reality-hybrid.patch)
и [uTLS](../../routing-core/patches/utls-1.9.0-alpha.1-require-reality-server-hybrid.patch).
Примените их к отдельным рабочим копиям соответствующих версий. При сборке
sing-box укажите локальную копию uTLS через `go mod edit -replace
github.com/metacubex/utls=<patched-utls-dir>`. Не заменяйте подписанные файлы
в кэше модулей. Патч исходящих соединений остаётся обязательным.
Для локальной приёмки запустите
`python3 tests/test-home-reality-ingress-hybrid.py <patched-sing-box>`.
Для общего Ansible-конфига и аварийного переключения используйте
`check-config` штатного init, который проверяет хеш и использует именно
рабочий бинарник. Пакетный sing-box такой вход не поддерживает.

Кандидат ARM64 собирайте с функциями действующего конфига. Для профиля с
REALITY/gRPC и Naive-входом проверялась статическая сборка с
`with_utls,with_grpc,with_quic,with_acme`. Это не универсальная замена
пакету с дополнительными функциями. Сначала проверяйте точный конфиг
исполняемым файлом кандидата. Для теста на роутере с уже
проверенным отдельным файлом в `/tmp` передайте `--binary` и
`--use-staged-binary`. Проба использует существующий файл без второй копии,
но по-прежнему проверяет запас памяти и отсутствие перегрузки ввода-вывода.
В этом запуске для проверки политики самого клиента переменную передают
процессу пробы, а флаг `--require-hybrid` реле не включают.

На контролируемой связке REALITY/gRPC должны проходить HTTPS с гибридом в строгом
режиме и HTTPS с классикой в контрольном запуске без строгого режима. Та же
классическая группа в строгом режиме должна вызвать отказ клиента. Затем
подтвердите авторизованный HTTPS с гибридом через оба действующих выхода на
самом роутере.

При временном переключении из RAM не меняйте штатный бинарник и загрузку
Entware. Проверки основного маршрута, DNS, anyT с прежней идентичностью и
авторизованным HTTPS, активных отдельных каналов и Tailscale выполняйте на самом
роутере. При отказе верните исходный процесс через независимый SSH или
подготовленный автоматический откат. RAM-режим не переживает перезагрузку и
может быть заменён штатным watchdog при восстановлении процесса. Его нельзя
считать постоянной политикой без отдельной проверки загрузки и восстановления.

### Постоянный запуск с диска

Штатный init sing-box поддерживает отдельный проверенный бинарник на диске
(`/opt/libexec/ghostroute/reality-strict/sing-box`) и ожидаемый SHA-256 в
`vault_router_strict_reality_sha256`. Пустое значение сохраняет прежний режим.
При заданном хеше init проверяет носитель и SHA-256 перед запуском. Если
кандидата нет, файл изменился либо остался на tmpfs, init не запускает вместо
него штатную классическую сборку. При плановом перезапуске проверка выполняется
до остановки работающего процесса. Статус также не выдаёт процесс без нужного
бинарника и включённой строгой политики за штатный.

Перед использованием нужен исправный носитель, проверенная копия конфигов,
независимый SSH и окно для перезапуска. Сохраните исходный бинарник и проверенный
способ отката. На назначенном диске сначала разместите проверенный артефакт в
отдельном пути, сверьте хеш, запустите `check` с действующим конфигом и
`strict-preflight` от нового init. Только затем переключайте основной процесс.
Штатный watchdog и загрузочный супервизор должны использовать тот же init.
Не включайте классическую сборку автоматически, если строгая не запустилась.

Работающий RAM-процесс не подтверждает приёмку диска. Закрывайте переход только
после реальной перезагрузки и перезапуска штатным watchdog. Проверяйте путь
исполняемого файла, гибрид на обоих выходах, отказ классического обмена в
контролируемой пробе, DNS, клиентские каналы и независимый доступ. QR и входы
при этой операции не меняются.

## Repeatable Telegram comparison

```bash
./modules/ghostroute-health-monitor/bin/telegram-egress-check
./modules/ghostroute-health-monitor/bin/telegram-egress-check --json
```

The control machine needs Ansible Vault access, Python with PyYAML and the
existing operator router SSH profile. The router needs its existing Python,
sing-box and curl. Default: three rounds, five native DC samples per backend,
eight-second socket timeouts. A degraded bank may take a few minutes.

The bank is `primary_vps`, `hermes_vps` and `backup_reality`. Private endpoint,
identity and TLS fields come from Vault. Each backend has a separate diagnostic
loopback SOCKS listener and an explicit route in a temporary sing-box process.
There is no fallback to another backend for a failed request. The binary copy
has a distinct process name; cleanup terminates only that diagnostic process.
No production service, route, firewall, catalog, credentials or client profile
is changed. Temporary files may contain credentials and are private and removed
afterwards. Production config hashes must match before and after the run.

The reserve profile builder supports TCP/Reality and gRPC/Reality. For gRPC it
uses the exported service name and ALPN, and rejects a Vision flow. Keep these
fields aligned with the production renderer; see
[router-only profile rotation](../../routing-core/docs/managed-egress-profile-rotation.md).

Evaluate all layers in this order:

| Layer | Evidence | What it does not prove |
|---|---|---|
| Vantage and control access | Tests originate on the router; administrative access works independently | The Mac/agent may use a different VPN/network |
| TCP and raw TLS | Separate reachability stages; raw TLS is advisory | Reality may legitimately reject generic TLS |
| Authenticated tunnel | Each diagnostic SOCKS inbound routes only to its own backend | Open TCP/TLS alone does not establish authentication |
| Native Telegram | Unauthenticated `req_pq_multi` receives a complete `resPQ` with the requested random nonce and correct frame length | Logged-in sessions, messages, calls or media downloads |
| Complete HTTPS transfer | Full successful bodies from Telegram web endpoints; timeout/partial response fails | Native media or sustained throughput |
| Exit identity | Owned exits must match the configured IPv4; reserve exit must be observed and differ from home WAN | Reserve IP permanence, country or reputation |
| Real client acceptance | iPhone on cellular through the affected channel and home Wi-Fi, including messages and new media from different chats | Multi-day stability after a single successful attempt |

The default native targets are public bootstrap DC endpoints reviewed against
the [official Telegram Desktop source](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/mtproto/mtproto_dc_options.cpp).
The probe follows Telegram's [abridged transport framing](https://core.telegram.org/mtproto/mtproto-transports)
and [unencrypted authorization-key exchange](https://core.telegram.org/mtproto/auth_key).
It does not sign in, obtain an account session or read user content.

Bootstrap DCs are a baseline, not a complete media/CDN inventory. For an actual
incident, supplement with reviewed destination/port pairs observed on the
affected client path. Keep that inventory local and gitignored:

```bash
./modules/ghostroute-health-monitor/bin/telegram-egress-check \
  --targets reports/telegram-targets.private.tsv --rounds 3 --timeout 8
```

The TSV has three whitespace-separated fields: an anonymous label, IPv4 address
and port. Include the baseline DCs as well as relevant observed destinations.
The output exposes only the labels, backend roles and results. It does not print
deployment endpoints, credentials or measured public IPs. A wrong nonce or
truncated response must fail; a successful header followed by a body timeout
must also fail. Native nonces validate response correlation, not server identity
or signed-in application behavior; tunnel identity is checked separately.

## Selection and rollback rule

- `eligible_for_client_trial` requires every native round, both full web
  transfers, the appropriate exit identity check and unchanged production config.
- A nonzero command exit means at least one backend failed. Read per-backend
  results; a healthy active backend does not make a failed inactive backend green.
- Even a green result requires explicit operator authorization for the actual
  routing change, relevant configuration tests and a private rollback snapshot.
- Preserve AI sensitive rules, ordinary managed rules, Channel M exclusion and
  client ingress. Refresh an active Amn projection when the policy changes.
- If a candidate fails, keep the working route. Do not test a failed candidate
  by moving production users onto it. Do not claim a proxy or an ISP is broken
  from a generic TLS probe alone.
- After an authorized change, verify the live policy and exit again, then obtain
  real-client messages/media acceptance. Mark an experiment and record its
  manual review window in private operator notes; a review date is not a timer.

## Distinguishing an endpoint fault from path interference

The scheduled `channel_a_reality` and `vps_path` probes cannot infer availability
from retained `reality-out` log entries. A failed active check with such entries
is `UNKNOWN`. A failed check without them remains `CRIT`. The Channel A SOCKS
probe requires a complete HTTPS transfer, a 2xx status and a single valid IPv4
address in the response. A different observed address triggers `WARN` when
the configured `reality-out` server is an IPv4 literal. With a hostname,
`OK` confirms SOCKS reachability and `exit_identity=unverified` records that
the observed address could not be compared with a configured IPv4 address.
The response is limited to 64 bytes. Both SOCKS and TCP probes consult the
recent service log only after an unsuccessful active check.
The TCP probe reads the active outbound's configured port and reports missing
configuration as `UNKNOWN`. TCP success establishes listener reachability only.
Run the local regression with
`python3 modules/ghostroute-health-monitor/tests/test-probe-availability.py`.

Use `egress-dpi-probe --from both` for a sanitized control/router comparison,
and read-only server diagnostics when needed. Confirm the actual control
vantage first: a Mac behind another VPN is not the home-router uplink.
Compare the same endpoint, SNI and client settings. A server-local TLS success
with a router-side timeout narrows the fault to the external path or its
handling, but does not by itself prove ISP blocking. A passive header-only TCP
trace can locate incomplete handshakes without recording payloads. Repeat
through an independent uplink before attributing filtering to a specific
network. Preserve both successes and failures in ignored local reports.

## Comparing transports and interpreting DPI signals

Keep an unavailable historical endpoint separate from a working implementation
of its former transport. Compare isolated authenticated routes from the router,
record repeat counts and median complete-response/first-byte times, and verify
production hashes before and after. Treat an expected unauthenticated API 401
as an application response; distinguish it from a tunnel failure.

Different endpoints and exits confound a TCP-versus-gRPC performance comparison.
A causal test needs both transports on a controlled server with the same exit,
paired alternating requests and an independent uplink. A saved endpoint also
failing through a working tunnel weakens a direct-home-path-only hypothesis,
without proving its cause. Raw TLS EOF/reset can occur on a working Reality
endpoint and must not be labelled confirmed DPI. Website HTML probes do not
prove video playback, model-generation latency or signed-in messaging/media.
Keep measured deployment evidence in private reports rather than public docs.

When a server is administratively reachable but the router cannot connect,
compare the same authenticated backend directly and through an isolated,
already-qualified relay. Verify the expected final exit in both cases. A
successful relayed tunnel with a failed direct connection narrows the problem
to the direct path; it does not establish which network or filter caused it.
If needed, compare initial TCP headers at the server with a synchronized router
attempt, storing no payloads. An absent SYN at the server is different evidence
from a SYN rejected by its firewall. Neither a running VM nor access to its
hosting control panel proves that the router can use its application listener.
Diagnostic detours must not silently become production routes; selection still
requires operator authorization and the normal rollback and acceptance gates.

## Local coverage

```bash
python3 modules/ghostroute-health-monitor/tests/test-telegram-egress-check.py
bash -n modules/ghostroute-health-monitor/bin/telegram-egress-check
```

Fixtures cover real SOCKS/MTProto framing, mismatched nonces, truncated replies,
partial HTTP transfers, exit-identity failures and backend preparation. They do
not replace the live router comparison or signed-in iPhone acceptance.
