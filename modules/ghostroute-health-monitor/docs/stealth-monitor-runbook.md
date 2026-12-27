# Runbook: Модуль мониторинга работоспособности GhostRoute

Этот runbook описывает, как читать локальные алерты на диске роутера и как
восстанавливать работоспособность вручную.

Модуль мониторинга сам ничего не чинит. Все действия, которые меняют runtime
состояние, требуют явного решения оператора.

## 30 секунд: куда смотреть

С локальной машины сначала смотри компактный ops-срез:

```bash
./modules/ghostroute-health-monitor/bin/status
./modules/ghostroute-health-monitor/bin/live-check
./modules/ghostroute-health-monitor/bin/leak-check
./modules/ghostroute-health-monitor/bin/managed-egress-check
./modules/ghostroute-health-monitor/bin/egress-backend-health
```

`status` подходит для ежедневной проверки: общий статус, drift count, емкость
`STEALTH_DOMAINS`, Channel A/Home Reality инварианты, Channel B ingress/relay,
rule-set mirror и последний non-OK probe.

`live-check` - короткая системная проверка "работают ли каналы сейчас". Она
проверяет Channel A/LAN REDIRECT, Home Reality, Channel B relay, Channel C1
Shadowrocket/native, dnsmasq/catalog/rule-set path, прямой домен из
`domains-no-vpn`, строгий iCloud Reality cover SNI контракт, прикладной
managed HTTP 204 smoke через SOCKS/Reality в `--active-probe` и свежие
sanitised sing-box события. Если команда запущена с control machine, где есть
Ansible/Vault, она также проверяет Console collector path: может ли VPS открыть
remote-router endpoint, который использует `/opt/ghostroute-console/router.env`.
По умолчанию это config/log check без внешних probe-запросов; результат пишется
в `reports/live-check/`.

Для C и D `live-check` проверяет цепочку доверия и имя из настроек канала.
Для D с явной ссылкой на общее имя C или без отдельного имени используется
настроенное имя C. В строгом режиме нужна поддержка гибридной группы
в OpenSSL, как при синхронизации TLS. Только после таймаута проверка
повторяется один раз через секунду. При успехе сохраняется отметка
`attempts=2 first=timeout`. Проверьте задержки диска и сообщения EXT4.
Повторный таймаут, неверное имя, ошибка рукопожатия или неполный ответ
с сертификатом блокируют выкладку.
Сверяйте имя уже выданного профиля отдельно, если оно отличается.
Успех локального TLS не подтверждает работу клиентского приложения.

Отдельно запускайте `channel-anyt-check`. Проверка ждёт освобождения
блокировки и готовности локального порта своего процесса в пределах лимита.
Она сверяет одобренные импорты, состояние восстановления и результат
аутентифицированного HTTPS. Для чтения статуса и проверки локальной конфигурации
выделено по 20 секунд. С 8 и 10 секунд соответственно проверка выводит
`slow=status` или `slow=probe-config` и время в миллисекундах. Сопоставьте
задержки с ожиданием диска. `probe-config-timeout` означает, что проверка
не успела завершиться. Отказ валидатора даёт `probe-config-failed`.
Тайм-ауты HTTPS и проверка сертификата сохраняются.
При отказе сохраните код `reason`, проверьте
соответствующий этап и не меняйте профили для повторной диагностики.

Для Channel C проверка требует, чтобы публичный C1 порт имел ровно один NAT
REDIRECT на соответствующий внутренний listener. Это защищает от ситуации,
когда сертификат на публичном порту валиден, но старое правило отправляет HTTPS
CONNECT в другой C1 handler. После переназначения C1 endpoint пересоздай и
повторно импортируй приватный `1-SR` QR/profile.

```bash
./modules/ghostroute-health-monitor/bin/live-check
./modules/ghostroute-health-monitor/bin/live-check --json
./modules/ghostroute-health-monitor/bin/live-check channel-c
# Проверить конкретный managed-домен из домашнего Wi-Fi пути
GHOSTROUTE_MANAGED_CHECK_DOMAIN=chatgpt.com ./modules/ghostroute-health-monitor/bin/live-check --no-log
```

Если default `live-check` зеленый, но пользовательский клиент все равно
жалуется, можно явно запустить bounded active probes:

```bash
./modules/ghostroute-health-monitor/bin/live-check --active-probe
```

Ориентир по времени: default 1-8 секунд; `--active-probe` 15-30 секунд.
Exit codes: `0` OK, `1` WARN, `2` CRIT, `64` usage.

Если жалоба звучит как "канал подключился, но URL-проба не открывается",
смотри `active_managed_http204`: он проверяет, что прикладной запрос
`google_generate_204` возвращает HTTP 204 через sing-box SOCKS/Reality path.
Это дополняет listener/exit-IP проверки и не требует менять клиентские QR.
Для captive-проверок отдельно важен `active_managed_plain_http204`: plain HTTP
`www.google.com:80/generate_204` должен проходить через точечный direct
compatibility exception, потому что этот HTTP endpoint может таймаутиться через
Reality path, даже когда HTTPS и обычный трафик уже здоровы.
`active_cover_sni` является advisory HTTP-probe к cover endpoint; отказ этого
endpoint принимать прямой router curl сам по себе не означает поломку
managed-path, если strict config, DNS и HTTP 204 checks зелёные.
Если Channel A ingress виден в логах, но там `lookup gateway.icloud.com:
SERVFAIL`, смотри `reality_cover_dns_rule`: sing-box должен резолвить cover SNI
через router-local dnsmasq, а не через managed DNS final.
Проверки split и cover DNS разбирают JSON действующей конфигурации с помощью
Entware Python. Порядок полей и одиночный inbound в массиве не меняют результат.
Отсутствующее правило, неверная цель или ошибка разбора оставляют gate закрытым.

Если Dashboard показывает `STALE`, а A/B/C с клиентов работают, смотри checks
`console_vps_router_profile` и `console_vps_router_tcp`. `WARN` там означает,
что data plane может быть здоровым, но Console collector с VPS не может собрать
свежие snapshots с роутера.

По умолчанию `status` не запускает полный `traffic-report`, чтобы оставаться
быстрым. Если нужен byte-level Home Reality / Channel A split прямо в этом выводе:

```bash
GHOSTROUTE_STATUS_WITH_TRAFFIC=1 ./modules/ghostroute-health-monitor/bin/status
```

`leak-check` запускай после жалобы на LTE/YouTube/Telegram, после изменений
каталога или после правок router/VPS transport. Команда проверяет Reality exit,
DNS/IPv6 policy и rule-set sync. При неудачной активной проверке выхода
сборщик смотрит последние записи `reality-out`. С ними результат пробы
будет `UNKNOWN`, без них — `CRIT`. Сводка `leak-check` относит `UNKNOWN`
к уровню `SKIP`. Успешные пробы SOCKS и TCP обходятся без чтения журнала.

`managed-egress-check` запускай при подозрении, что primary VPS path заблокирован
провайдером или upstream-сетью, и после переключения `reality-out` на резервный
backend. Он сравнивает primary VPS TCP/TLS path с текущим active managed egress,
включая endpoint-пробы `hermes_vps`, когда он сконфигурирован
(`hermes_tcp` / `hermes_tls`), проверяет application canaries через router SOCKS
и не печатает реальные endpoint/IP/provider значения. В backup mode падение `primary_tls` остаётся
`WARN`, пока active canaries зелёные; switchback на primary делай только после
нескольких зелёных `primary_tls`.

`egress-backend-health` используй, когда нужен именно backend-bank с ролями
`primary_vps`, `backup_reality`, `hermes_vps`, а не только текущий active check.
Команда читает безопасный TSV с Vault references, делает router-side TCP/TLS
probe для каждой роли и отдельно гоняет application canaries через активный
SOCKS. TCP/TLS для inactive backend-ов являются advisory; canonical proof для
текущего backend-а - app canaries. Вывод human/JSON не должен содержать реальные
endpoint, IP, provider, UUID, key или SNI значения.

На роутере primary path:

```text
/opt/var/log/router_configuration/health-monitor
```

Fallback:

```text
/jffs/addons/router_configuration/health-monitor
```

Большой sing-box connection log отдельно ограничивается hourly cron:

```text
/jffs/scripts/rotate-singbox-log
/opt/var/log/sing-box.log
/opt/var/log/router_configuration/sing-box-archive/
```

Default policy: rotate active log above 64 MiB, keep last 200000 lines in the
active file, gzip archive when available, delete archives older than 3 days.

Быстрый порядок чтения:

```sh
cd /opt/var/log/router_configuration/health-monitor
ls STATUS_*
cat summary-latest.md
cat alerts/$(date +%F).md
tail -50 raw/$(date +%F).jsonl
```

Если видишь `STATUS_OK`, общий статус зеленый. Если видишь `STATUS_FAIL`,
сначала читай `summary-latest.md`, затем `alerts/<today>.md`.

Если агрегатор видит оборванную запись, пустое имя пробы, недопустимый статус
или не находит ни одной корректной записи, появляется `monitor_input=UNKNOWN`.
Общий статус в этом случае как минимум WARN. Подтверждённый CRIT сохраняется.
Проверь целостность текущего журнала и успешность сбора. Неполные данные
сами по себе не доказывают отказ канала.

## Как работать с алертами на диске роутера

1. Не удаляй `STATUS_FAIL`, `alerts/*.md`, `alerts/*.jsonl` или raw logs.
2. Открой `summary-latest.md` и найди `Non-OK Checks`.
3. Открой `alerts/$(date +%F).md` и посмотри последнюю смену статуса.
4. Если нужен точный факт, найди probe в `raw/$(date +%F).jsonl`.
5. Выполни ручную диагностику по секции ниже.
6. После восстановления запусти `/jffs/scripts/health-monitor/run-once` для
   свежего среза или дождись следующего часового цикла, пока `aggregate`
   вернет `STATUS_OK`.

Пример:

```sh
BASE=/opt/var/log/router_configuration/health-monitor
test -f "$BASE/STATUS_FAIL" && sed -n '1,220p' "$BASE/summary-latest.md"
sed -n '1,220p' "$BASE/alerts/$(date +%F).md"
grep '"probe":"rule_set_sync"' "$BASE/raw/$(date +%F).jsonl" | tail -10
```

## Что можно делать read-only

Можно без отдельного OK:

```sh
./modules/ghostroute-health-monitor/bin/status
./modules/ghostroute-health-monitor/bin/leak-check
./modules/ghostroute-health-monitor/bin/managed-egress-check
./modules/ghostroute-health-monitor/bin/egress-backend-health
cat /opt/var/log/router_configuration/health-monitor/status.json
cat /opt/var/log/router_configuration/health-monitor/summary-latest.md
cat /opt/var/log/router_configuration/health-monitor/alerts/$(date +%F).md
/jffs/scripts/health-monitor/run-once
netstat -nlp
ipset list STEALTH_DOMAINS | head
iptables -S INPUT
iptables -t nat -S PREROUTING
tail -200 /opt/var/log/sing-box.log
```

`status`, `leak-check`, `managed-egress-check` и `egress-backend-health` не
рестартят сервисы, не меняют `iptables`/`ipset`, не запускают mutating Ansible и
не трогают secrets. `leak-check` может дописать свежие probe events в
health-monitor storage, потому что это monitoring-owned evidence, а не
production routing state.

Нельзя без явного operator OK:

- рестартить `sing-box`, `dnsmasq`, Caddy, Xray;
- менять `iptables`, `ipset`, `ip rule`;
- менять `nvram`;
- запускать `./deploy.sh` или Ansible playbooks;
- включать emergency WireGuard fallback;
- удалять alert/raw историю.

## Recovery by probe

### `channel_a_reality` CRIT

Проба требует завершённый HTTPS-ответ с кодом 2xx и единственным корректным
IPv4 в теле. Для адреса сервера в виде IPv4 несовпадение даёт `WARN`.
Для доменного имени `exit_identity=unverified` означает, что сравнение
не проводилось. Если ответ неполный, проверьте `curl_rc` и `http_code`.

Read-only диагностика:

```sh
netstat -nlp 2>/dev/null | grep -E ':(<router-socks-port>|<lan-redirect-port>|<home-reality-port>) '
tail -100 /opt/var/log/sing-box.log
curl -sm 8 --proxy socks5h://127.0.0.1:<router-socks-port> https://api.ipify.org
```

Вероятные причины:

- sing-box работает, но outbound до VPS сломан;
- Caddy/Xray на VPS недоступны;
- home WAN до VPS деградировал;
- Reality config drift.

Manual recovery требует operator OK: restart sing-box, Ansible verify, VPS
service recovery.

### `vps_path` CRIT

Смысл: роутер не может открыть TCP/443 к Reality VPS.

Сначала запустите `live-check --json --active-probe channel-a`: SSH/admin
доступ и одиночный TCP probe не доказывают managed HTTPS data-plane. Если
managed egress/HTTP падают при живом direct control, переходите к
[`docs/managed-egress-vps-boot-recovery.md`](../../../docs/managed-egress-vps-boot-recovery.md).
Не запускайте broad Docker/Caddy/Xray restart до проверки unit graph, provider
firewall и host UFW как отдельных плоскостей.

```sh
grep -A40 '"tag": "reality-out"' /opt/etc/sing-box/config.json
nc -z -w 5 <vps_host> 443
```

Если TCP/443 не открывается, проверь home WAN, VPS firewall, Caddy listener,
provider status. Не меняй routing catalog: это transport problem.

### `singbox_health` CRIT

Смысл: process/listeners missing.

```sh
ps | grep '[s]ing-box'
netstat -nlp 2>/dev/null | grep -E ':(<lan-redirect-port>|<router-socks-port>|<home-reality-port>) '
tail -200 /opt/var/log/sing-box.log
```

Manual recovery: restart `S99singbox` только после просмотра логов и явного OK.

### `home_reality_ingress` CRIT/WARN

Смысл: remote/mobile clients may not enter home router on `:<home-reality-port>`.

```sh
netstat -nlp 2>/dev/null | grep ':<home-reality-port> '
iptables -S INPUT | grep <home-reality-port>
iptables -t mangle -S | grep <home-reality-port>
```

Если listener отсутствует, смотри sing-box inbound config. Если listener есть,
но firewall/MSS drift, смотри `firewall-start` / `stealth-route-init.sh`.
Применение hook меняет runtime и требует OK.

### `mobile_activity` WARN

Смысл: сегодня в sing-box log не было Home Reality клиентов.

Это не всегда поломка: телефоны могли не пользоваться профилем.

Проверить:

```sh
tail -500 /opt/var/log/sing-box.log | grep 'inbound/vless\[reality-in\]'
```

Если устройство должно быть активно, проверить QR/profile в клиентском
приложении, порт `:<home-reality-port>`, домашний публичный host/IP.

### `mobile_routing_leaks` WARN

Home Reality and Channel B checks also read simple exact direct routes from
the rendered policy. A match requires the same inbound, complete hostname
and destination port. A different port, subdomain, another inbound or a rule
with additional conditions cannot suppress a warning. If the generated
format changes, check the parser against the new fixture before relying on
an exception. The monitor only reads the policy.

В проверках Home Reality и Channel B прямое исключение из конфигурации
требует совпадения входящего канала, полного имени и порта назначения.
Поддомен, другой порт или правило с дополнительным условием не снимают
предупреждение. При изменении формата конфигурации сначала проверьте
разбор на тестовом примере. Монитор читает правила и не меняет маршруты.

Для проверок клиентских соединений в обоих каталогах ищутся полное имя
и его родительские домены по границам меток. Прямое исключение имеет
приоритет над родительским managed-доменом. Если отчёт перестал укладываться
в лимит служебного вызова, сначала сравните длительность отдельных проверок.
Сохраните полное окно журнала и действующий тайм-аут.

Смысл: connection-ID scan по Channel A / Home Reality
`inbound/vless[reality-in]` нашел возможный неправильный outbound:

- managed-looking destination ушел через `direct-out`;
- RU/direct-looking destination, не покрытый STEALTH catalog, ушел через
  `reality-out`.

Router-local события `dnscrypt-socks-in` сюда не входят.

Проверить:

```sh
/jffs/scripts/health-monitor/run-once
tail -1000 /opt/var/log/sing-box.log | grep -E 'reality-in|reality-out|direct-out'
```

С локальной машины полезно:

```bash
./modules/traffic-observatory/bin/traffic-report today
```

Не меняй catalog только по одному heuristic alert. Сначала проверь
`rule_set_sync` и traffic report.

### `channel_b_routing_leaks` WARN

Смысл: connection-ID scan по Channel B
`inbound/socks[channel-b-relay-socks]` нашел возможный неправильный outbound:

- managed-looking destination ушел через `direct-out`;
- RU/direct-looking destination, не покрытый STEALTH catalog, ушел через
  `reality-out`;
- часть Channel B relay connection IDs осталась без outbound в текущем log window.

Проверить:

```sh
/jffs/scripts/health-monitor/run-probes --probe channel_b_routing_leaks
tail -1000 /opt/var/log/sing-box.log | grep -E 'channel-b-relay-socks|reality-out|direct-out'
```

С локальной машины полезно:

```bash
./modules/ghostroute-health-monitor/bin/status
./modules/traffic-observatory/bin/traffic-report today
```

Если `traffic-report` пишет `OK: no RU/direct-looking Home Reality destination
via VPS` и Channel B relay split без unresolved, сначала считай alert
диагностическим сигналом, а не доказательством поломки.

### `channel_c_routing_leaks` WARN

Смысл: задел под Channel C / Naive
`channel-c-naive-in`. Probe использует тот же connection-ID split scan:

- managed-looking destination ушел через `direct-out`;
- RU/direct-looking destination, не покрытый STEALTH catalog, ушел через
  `reality-out`;
- часть Channel C connection IDs осталась без outbound в текущем log window.

Проверить:

```sh
/jffs/scripts/health-monitor/run-probes --probe channel_c_routing_leaks
tail -1000 /opt/var/log/sing-box.log | grep -E 'channel-c-naive-in|reality-out|direct-out'
```

Если Channel C сейчас не используется, нормальный результат:
`total=0 reality=0 direct=0 unresolved=0`.

### `rule_set_sync` CRIT

Проба сравнивает ручной и автоматический STEALTH-каталоги после фильтрации
исключений с sing-box source rule-set. Журнал содержит только счетчики
отсутствующих и лишних правил.

Проверить:

```sh
/jffs/scripts/health-monitor/run-probes --probe rule_set_sync
grep '"probe":"rule_set_sync"' /opt/var/log/router_configuration/health-monitor/raw/$(date +%F).jsonl | tail -5
```

Ожидаемый rule-set:

```text
/opt/etc/sing-box/rule-sets/stealth-domains.json
```

Он должен содержать `domain_suffix`.

Manual recovery с OK:

```sh
/jffs/scripts/update-singbox-rule-sets.sh --restart-if-changed
```

### `dns_policy_runtime` и `dns_canary_path` WARN/UNKNOWN

Обе пробы выполняются в штатном почасовом цикле и доступны по отдельности.

```sh
/jffs/scripts/health-monitor/run-probes --probe dns_policy_runtime
/jffs/scripts/health-monitor/run-probes --probe dns_canary_path
```

`dns_policy_runtime` проверяет цепочку `conf-file` от конфигурации работающего
dnsmasq, наличие ручного и generated managed файлов и отсутствие прямого
подключения сырого автокаталога. Счетчики показывают отсутствующие, лишние и
запрещенные правила, неверный managed DNS forwarder и отсутствие ссылки
маршрута Home Reality на локальный rule-set. Для непустого автокаталога
требуется файл границ `auto-domain-boundaries.txt`. Ненулевой
`config_newer_than_dnsmasq` означает, что файл изменился после запуска процесса.
Если во время сверки менялись входные файлы или автокаталог обновился
менее десяти секунд назад, расхождение получает `UNKNOWN` с
`policy_update_in_progress`.
Проверка опирается на конфигурацию на диске и время запуска процесса. Фактическое
поведение DNS и наполнение kernel ipset проверяет следующая проба.

`dns_canary_path` отправляет по одному запросу типа A для каждого из двух
базовых доменов через локальный dnsmasq. Для каждого ответа проверяются все адреса
запрошенного имени и его CNAME-цепочки в `STEALTH_DOMAINS`. В журнале
`canary_1` и `canary_2` следуют порядку имён в `CANARIES`. Проба отправляет
только эти заранее заданные публичные имена через loopback. Возможные
результаты включают `nxdomain`, `servfail`, `no_a`, `non_public_a`,
`timeout`, `dns_error` и `error`. При ответе с непубличным адресом ipset
для этого ответа не проверяется.
`ipset_missing` и `ipset_partial` показывают, что отсутствуют все или часть
адресов, включая ситуацию, когда DNS ответил из кэша. При сбое отдельный
запрос к локальному dnscrypt-proxy фиксирует класс ответа в `dnscrypt_1`
или `dnscrypt_2`. Он не меняет маршрутизацию и не использует публичный
резолвер напрямую. Лимит составляет четыре DNS-запроса, две секунды на
запрос и двенадцать секунд на всю пробу. В журнал попадают только классы
результатов и счетчики.

При `WARN` сопоставьте оба сигнала, затем проверьте состояние локальных
dnsmasq и dnscrypt-proxy. Успешный ответ dnscrypt при сбое dnsmasq сужает
область диагностики. DNS-ответ или его отсутствие сами по себе не
устанавливают причину сбоя. Пробы не меняют правила и не перезапускают службы.

### `dns_ipv6_leaks` WARN/CRIT

Смысл: IPv6/DNS policy drift or plain DNS sample on WAN.

```sh
nvram get ipv6_service
ip -6 addr show dev br0
ip -6 addr show dev wan0
grep '^filter-AAAA$' /jffs/configs/dnsmasq.conf.add
WAN=$(nvram get wan0_ifname)
timeout 30 /opt/bin/tcpdump -nn -i "$WAN" 'udp port 53'
```

Plain DNS or global IPv6 is privacy-sensitive. Do not "fix" by changing
catalog. First identify source and policy drift.

### `wireguard_resurrection` CRIT

Смысл: retired WireGuard снова появился в runtime.

```sh
nvram get wgs1_enable
nvram get wgc1_enable
ip link show wgs1
ip link show wgc1
ip rule show | grep -E '0x1000|wgc1'
ipset list VPN_DOMAINS
```

Manual recovery follows WireGuard cleanup docs. Emergency fallback is separate
and should be enabled only for catastrophic Reality outage.

### `catalog_health` WARN/CRIT

Смысл: missing ipset or STEALTH catalog capacity risk.

```sh
ipset list STEALTH_DOMAINS | head -30
ipset list VPN_STATIC_NETS | head -30
```

For growth/capacity review:

```bash
./modules/ghostroute-health-monitor/bin/router-health-report
./modules/dns-catalog-intelligence/bin/catalog-review-report
```

### `performance_rtt` WARN/CRIT

Смысл: bounded RTT sample through Reality SOCKS is slow.

```sh
curl -sm 8 --proxy socks5h://127.0.0.1:<router-socks-port> -o /dev/null -w '%{time_total}\n' https://api.ipify.org
cat /proc/net/snmp | grep '^Tcp:'
```

Correlate with `tcp_retransmits`, home WAN load, VPS load, user reports.

### `tcp_retransmits` WARN/CRIT

Смысл: TCP retransmit ratio increased.

```sh
cat /proc/net/snmp | grep '^Tcp:'
iptables -t mangle -S | grep TCPMSS
```

Common causes: Wi-Fi loss, ISP path loss, bad MTU/MSS, VPS congestion.

### `snapshot_freshness` WARN/CRIT

Смысл: traffic/report snapshots stale.

```sh
cru l | grep -E 'TrafficSnapshot|TrafficDailyClose|HealthMonitor'
ls -l /opt/var/log/router_configuration/interface-counters.tsv
ls -lt /opt/var/log/router_configuration/daily/ | head
```

If cron is stopped, restarting cron is a runtime action and needs OK.

## Сценарии по симптомам

### 1. Появился `STATUS_FAIL`

- Symptom: sentinel показывает `STATUS_FAIL`, пользовательских жалоб может не быть.
- First files: `summary-latest.md`, затем `alerts/$(date +%F).md`.
- Likely probes: любой non-OK в секции `Non-OK Checks`.
- Read-only diagnostics: `cat status.json`, `grep -A80 'Non-OK Checks' summary-latest.md`.
- Forbidden: удалять sentinel/alerts или перезапускать сервисы ради "очистки" статуса.
- Recovery with OK: выполнять только action из соответствующего probe runbook.
- Confirmation: `/jffs/scripts/health-monitor/run-once`, затем `ls STATUS_*`.

### 2. На iPhone сайты медленные

- Symptom: remote/mobile профиль работает, но страницы открываются медленно.
- First files: `summary-latest.md`, `traffic-report today`, VPS summary если доступен.
- Likely probes: `performance_rtt`, `tcp_retransmits`, `mobile_routing_leaks`, VPS `vps_disk_space`.
- Read-only diagnostics: `tail -1000 /opt/var/log/sing-box.log | grep -E 'reality-in|reality-out'`.
- Forbidden: менять SNI/keypair, catalog или routing без evidence.
- Recovery with OK: перезапуск sing-box/Xray только если probe указывает на service failure.
- Confirmation: `run-once`, затем проверить RTT evidence и пользовательский симптом.

### 3. На iPhone показывает не тот IP

- Symptom: checker показывает домашний IP для managed site или VPS exit IP для direct site.
- First files: `summary-latest.md`, `alerts/<today>.md`, `traffic-report today`.
- Likely probes: `mobile_routing_leaks`, `rule_set_sync`, будущий `mobile_self_check`.
- Read-only diagnostics: проверить `reality-in -> reality-out/direct-out` в sing-box log.
- Forbidden: добавлять домены вслепую только по одному screenshot.
- Recovery with OK: sync rule-set или catalog update после подтверждения домена.
- Confirmation: `rule_set_sync OK`, no `mobile_routing_leaks`, повторный checker.

### 4. Конкретный сайт не открывается

- Symptom: один сайт не работает, остальные направления нормальные.
- First files: `summary-latest.md`, `traffic-report today`, DNS/catatalog docs.
- Likely probes: `rule_set_sync`, `catalog_health`, `dns_ipv6_leaks`.
- Read-only diagnostics: проверить DNS family, ipset hit, наличие домена в dnsmasq и rule-set.
- Forbidden: перезапускать весь stack до проверки, что проблема не в одном домене.
- Recovery with OK: добавить/исключить домен, regenerate rule-sets, затем targeted verify.
- Confirmation: сайт открывается, `rule_set_sync OK`.

### 5. Managed domain ушел direct

- Symptom: managed-сайт видит home WAN вместо VPS.
- First files: `alerts/<today>.md`, raw events по `mobile_routing_leaks` и `rule_set_sync`.
- Likely probes: `rule_set_sync`, `mobile_routing_leaks`, `channel_a_reality`.
- Read-only diagnostics: `grep domain /jffs/configs/dnsmasq.conf.add`, проверить `domain_suffix`.
- Forbidden: менять VPS/Xray, если drift только в catalog/rule-set.
- Recovery with OK: `/jffs/scripts/update-singbox-rule-sets.sh --restart-if-changed`.
- Confirmation: new raw event по `rule_set_sync` со статусом `OK`.

### 6. VPS / Reality down

- Symptom: managed-трафик массово не работает или `channel_a_reality`/`vps_path` CRIT.
- First files: router `summary-latest.md`, VPS `summary-latest.md`, merged report.
- Likely probes: router `channel_a_reality`, `vps_path`; VPS `caddy_listener`, `xray_reality_listener`, `xray_container`.
- Read-only diagnostics: `nc -z -w 5 <vps_host> 443`, `ss -tlnp`, `docker ps`.
- Forbidden: включать emergency fallback без понимания, что VPS или home path сломан.
- Recovery with OK: service recovery на конкретном сломанном слое; для
  Docker/resolver boot после restart/reboot используйте
  [`docs/managed-egress-vps-boot-recovery.md`](../../../docs/managed-egress-vps-boot-recovery.md),
  а не массовый restart stack.
- Confirmation: router `STATUS_OK`, VPS `STATUS_OK`, merged report `Overall OK`.

### 7. `rule_set_sync` CRIT

- Symptom: dnsmasq STEALTH catalog и sing-box `domain_suffix` rule-set разошлись.
- First files: raw events по `rule_set_sync`, `summary-latest.md`.
- Likely probes: `rule_set_sync`, затем `mobile_routing_leaks`.
- Read-only diagnostics: сравнить `/jffs/configs/dnsmasq.conf.add` и `/opt/etc/sing-box/rule-sets/stealth-domains.json`.
- Forbidden: править JSON вручную на роутере.
- Recovery with OK: regenerate rule-set штатным скриптом.
- Confirmation: `run-probes --probe rule_set_sync`, затем `status OK`.

### 8. DNS / IPv6 leak

- Symptom: `dns_ipv6_leaks` WARN/CRIT или подозрение на обход DNS policy.
- First files: `summary-latest.md`, raw evidence по `dns_ipv6_leaks`.
- Likely probes: `dns_ipv6_leaks`, `wireguard_resurrection`.
- Read-only diagnostics: `nvram get ipv6_service`, `ip -6 addr`, bounded tcpdump sample.
- Forbidden: включать IPv6 или менять DNS upstream без отдельного решения.
- Recovery with OK: вернуть Merlin IPv6 disabled, восстановить DNS guard/filter-AAAA.
- Confirmation: `dns_ipv6_leaks OK`, `verify.sh` IPv6 Policy OK.

### 9. WireGuard resurrection

- Symptom: старый WireGuard появился в runtime.
- First files: `summary-latest.md`, `verify.sh` output.
- Likely probes: `wireguard_resurrection`.
- Read-only diagnostics: `nvram get wgs1_enable`, `ip link show wgs1`, `ip rule show`.
- Forbidden: использовать retired WireGuard как обычный режим.
- Recovery with OK: выполнить decommission cleanup или emergency flow по отдельному runbook.
- Confirmation: `wgs1/wgc1` inactive, `VPN_DOMAINS` absent, `verify.sh OK`.

### 10. Stale snapshots

- Symptom: отчеты есть, но данные старые.
- First files: `summary-latest.md`, `cru l`, traffic report timestamps.
- Likely probes: `snapshot_freshness`.
- Read-only diagnostics: `ls -l /opt/var/log/router_configuration/*counters*`, `cru l`.
- Forbidden: удалять старые snapshots как способ "починки".
- Recovery with OK: восстановить cron/service hook и запустить targeted snapshot.
- Confirmation: `snapshot_freshness OK` после `run-once`.

## После восстановления

Плановый цикл идет раз в час: `run-probes` в `00` минут, `aggregate` в `02`.
Если нужен быстрый post-recovery verdict, не жди следующего часа, а запусти
read-only one-shot.

1. Запусти read-only check:

   ```sh
   /jffs/scripts/health-monitor/run-once
   ```

2. Проверь sentinel:

   ```sh
   ls /opt/var/log/router_configuration/health-monitor/STATUS_*
   ```

3. Прочитай recovery alert в `alerts/<today>.md`. Нормально, если там есть
   переход `CRIT -> OK`.

4. Не удаляй историю алертов. Она нужна для post-incident review.

## Не входит в текущий active rollout

Не входит в текущий active rollout:

- external notifications через ntfy/Telegram/SMS;
- public mobile self-check receiver на Caddy, пока явно не задан hostname/token;
- automatic remediation;
- Prometheus/Grafana.

Эти функции могут читать тот же local alert ledger, но должны проектироваться
отдельно.
