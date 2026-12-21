# Управление доменами и IP-сетями

## Главное правило

Активный managed domain catalog теперь один:

| Файл | ipset | Для кого | Egress |
|---|---|---|---|
| `configs/dnsmasq-stealth.conf.add` | `STEALTH_DOMAINS` | домашняя LAN/Wi-Fi и mobile Home Reality split | managed -> Reality; non-managed -> direct |
| `configs/private/dnsmasq-stealth.local.conf.add` | `STEALTH_DOMAINS` | локальные/private overrides, добавляются при deploy | managed -> Reality |
| `/jffs/configs/dnsmasq-autodiscovered.conf.add` | `STEALTH_DOMAINS` | auto-discovery после DNS-наблюдения и проверок | managed -> Reality |
| `configs/static-networks.txt` | `VPN_STATIC_NETS` | direct-IP/static CIDR services, например Telegram/Apple/Meta/imo | managed -> Reality |
| `secrets/static-networks.local.txt` | `VPN_STATIC_NETS` | локальные тестовые/приватные IP, включая SSH-проверку VPS | managed -> Reality |
| `configs/domains-no-vpn.txt` | no ipset | запрет auto-add для чувствительных direct-доменов | direct/home WAN |

Advisory-only идеи по сужению каталога лежат в
[modules/dns-catalog-intelligence/docs/stealth-domains-curation-audit.md](stealth-domains-curation-audit.md). Этот
документ ничего не удаляет из runtime catalog; он фиксирует evidence и будущие
предложения.

`VPN_DOMAINS` удалён из нормальной схемы. `VPN_STATIC_NETS` остаётся, потому что
Channel A использует этот исторически названный ipset для direct-IP/static CIDR.
Несмотря на имя, `VPN_STATIC_NETS` является частью managed split: Wi-Fi/LAN и
mobile Channels A/B/C должны отправлять эти CIDR в Reality outbound так же, как
домены из `STEALTH_DOMAINS`.

Remote mobile QR/VLESS-клиенты не зависят от ipset на первом hop: они идут на
домашний ASUS `:<home-reality-port>` и попадают в router-side Reality inbound. После этого
sing-box использует rule-set, собранный из `STEALTH_DOMAINS` и
`VPN_STATIC_NETS`: managed-направления уходят в Reality outbound до VPS,
non-managed-направления уходят через `direct-out` и домашний WAN.

Полная схема: [modules/routing-core/docs/network-flow-and-observer-model.md](../../routing-core/docs/network-flow-and-observer-model.md).

Пример: imo Messenger остаётся managed через `imo.im`, `imoim.net` и
`imoapp.com` в `STEALTH_DOMAINS`, а media/CDN fallback закрывается текущими
PageBites/AS36131 сетями в `VPN_STATIC_NETS`. `imo.im` покрывает его
поддомены (`auth`, `api`, `cdn`, `tunnel`), а `imoim.net` — официальные web,
asset и feedback хосты. Если картинки/медиа не открываются, сначала
проверяйте конкретные PageBites CIDR в `configs/static-networks.txt`, а не
добавляйте отдельные `cdn*.imo.im`: parent-domain `imo.im` уже покрывает эти
поддомены.

## Добавить домен вручную

### TradingView

TradingView uses the shared managed split on LAN/Wi-Fi and home-first Channels
A/B/C. The catalog contains `tradingview.com` (including `ru`, `www`, `data`,
`pushstream`, `scanner`, `pine-facade`, `pricealerts`, `static`, `s3` and
`s3-symbol-logo` subdomains), `tradingview-widget.com` for widgets, and the
exact upload CDN tenant `tradingview-user-uploads.b-cdn.net`.

Sources: the public [chart page](https://ru.tradingview.com/chart/) references
the service hosts and upload CDN;
[widget documentation](https://www.tradingview.com/widget-docs/widgets/watchlists/market-quotes/)
identifies `widgets.tradingview-widget.com`; the
[alerts troubleshooting guide](https://www.tradingview.com/support/solutions/43000732768-errors-when-creating-loading-alerts/)
identifies `pricealerts.tradingview.com`. Parent-domain rules cover their
subdomains; adding separate rules for each API host is unnecessary. Do not add
shared `b-cdn.net`, cloud-provider ranges, or unrelated advertising domains.
Broker login/order endpoints on other domains require separate evidence.

After deployment, check that all three catalog entries appear in both the
managed DNS include and generated `stealth-domains.json`. Resolve representative
hosts through router dnsmasq and verify their IPv4 addresses enter
`STEALTH_DOMAINS`. Reopen the chart to refresh cached DNS and WebSocket sessions.

### Приложения на общем хостинге

`cheap-intelligence.vercel.app` включён в managed-каталог отдельным tenant-хостом.
Правило покрывает страницу, API и Next.js JS/CSS на том же origin. Общий
`vercel.app` и сети платформы целиком добавлять не нужно.

Проверяйте загрузку обязательных JS/CSS полностью: HTTP 200 главной страницы
не доказывает работоспособность приложения. После изменения каталога проверьте
managed DNS include, `stealth-domains.json`, заполнение `STEALTH_DOMAINS` и
повторное открытие страницы с домашнего Wi-Fi и через выбранный канал.
Активный Amn lab перечитывает локальные rule-set при отдельном stop/start;
его отдельная конфигурация не получает обновления production автоматически.

### Ручное правило

Добавьте только `STEALTH_DOMAINS`:

```text
# configs/dnsmasq-stealth.conf.add
ipset=/example.com/STEALTH_DOMAINS
```

Правило покрывает указанный суффикс и его поддомены. При переносе
`DOMAIN-SUFFIX` не дублируйте хосты, уже покрытые родительским правилом,
и не переносите имя клиентской группы выхода. Каталог использует штатный
managed-выход GhostRoute и не меняет приоритет отдельной sensitive-политики.

Не добавляйте:

```text
ipset=/example.com/VPN_DOMAINS
server=/example.com/1.1.1.1@wgc1
server=/example.com/9.9.9.9@wgc1
```

DNS upstream теперь policy-based:

```text
managed foreign domains -> /jffs/configs/dnsmasq-vps-managed.conf.add -> 127.0.0.1#<dnscrypt-port> -> dnscrypt -> sing-box SOCKS/Reality
RU/direct/default domains -> dnsmasq default home/RF resolver
```

`dnsmasq-vps-managed.conf.add` генерируется из managed catalog автоматически.
Из правил `server=` исключены региональные зоны и `configs/domains-no-vpn.txt`.
Для регионального домена может существовать правило `ipset=` при сохранении
домашнего DNS. Домены из
`configs/domains-no-vpn.txt` также вырезаются из mobile
`stealth-domains.json`, чтобы stale auto-discovery не отправлял direct/control
plane хосты через Channels A/B/C.

## Deploy

```bash
ROUTER=<router_lan_ip> ./deploy.sh
cd ansible
ansible-playbook playbooks/20-stealth-router.yml
ansible-playbook playbooks/99-verify.yml
```

Ansible подключает ручной каталог и сгенерированные правила к dnsmasq.
`deploy.sh` сохраняет ранее подключённые сгенерированные правила и подключает
их при наличии установленного managed DNS resolver.

```text
conf-file=/jffs/configs/dnsmasq-stealth.conf.add
conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add
```

The same repo catalogs feed mobile Home Reality split routing. During deploy,
`modules/routing-core/router/update-singbox-rule-sets.sh` regenerates sing-box source rule-sets from:

- `configs/dnsmasq-stealth.conf.add` -> `stealth-domains.json`
- `/jffs/configs/dnsmasq-autodiscovered.conf.add` -> `stealth-domains.json`
  и LAN ipset-правила в `dnsmasq-vps-managed.conf.add`
- `configs/auto-domain-boundaries.txt` -> границы допустимых auto-суффиксов
- `configs/domains-no-vpn.txt` -> исключения из `stealth-domains.json`
- `configs/static-networks.txt` -> `stealth-static.json`
- live/snapshotted `STEALTH_DOMAINS` IPv4 entries -> `stealth-static.json`

Do not edit `/opt/etc/sing-box/rule-sets/*.json` manually; they are generated
artifacts and will be overwritten.

При автоматическом обновлении генератор вызывает `check-config` штатного
init-скрипта sing-box. Он проверяет конфигурацию тем же бинарником, которым
запускается служба. При ошибке перезапуск не выполняется. Для старого init
без этой команды остаётся проверка через `sing-box check`.

Обновление автокаталога и генератор защищены от параллельного запуска.
Если проверка отклонит новые правила, генератор вернёт предыдущие JSON
и сохранит прежний файл для dnsmasq. Следующий цикл повторит обновление,
даже если список остался прежним. При ротации журнала и смене правил
достаточно одного перезапуска dnsmasq. После отказа службы остаётся метка
повторной активации. Если питание пропало во время замены файлов, проверьте
рабочие процессы, резервные JSON и метки перед восстановлением.

Перед заменой правил проверьте [контроллер аварийного выхода](../../routing-core/docs/emergency-egress.md)
и [условия обслуживания anyT](../../routing-core/docs/channel-anytls-lab.md#maintenance-acceptance-checklist).
Изменение содержимого общего файла правил запускает защиту anyT даже при
`--no-restart`. Заранее согласуйте перерыв, сохраните рабочую копию и
проверьте кандидат в отдельном каталоге. При откате восстановите одним
комплектом каталоги, список границ, генератор и сгенерированные файлы.
Повторите проверки служб и DNS после восстановления.

После обновления проверьте несколько IPv4-ответов через DNS роутера и их
попадание в `STEALTH_DOMAINS`. Изменение каталога не требует обновления
VPS-выхода или переимпорта клиентских профилей.

`api.ipify.org` is intentionally covered by `ipset=/ipify.org/STEALTH_DOMAINS`
only as a managed-split parity checker. The real invariant is broader:
LAN/Wi-Fi, Channel A mobile, Channel B, and both Channel C variants must all use
the same router-side policy after ingress:

```text
STEALTH_DOMAINS / VPN_STATIC_NETS -> Reality outbound -> VPS
direct exceptions                 -> home WAN direct
everything else                   -> home WAN direct
```

Ручные домены вроде Telegram (`telegram.org`, `t.me`) и direct-IP сети Telegram
из `configs/static-networks.txt` проверяются отдельно: доменные правила попадают
в `stealth-domains.json`, а CIDR — в `stealth-static.json`. Российские TLD и
домены из `domains-no-vpn.txt` не должны попадать в auto-managed каталог.

Некоторые игровые и media-сервисы резолвятся через CNAME-цепочки в cloud/CDN.
Если DNS-логи показывают, что клиент отдельно спрашивает стабильный backend
hostname, можно добавить точный CNAME-target рядом с базовым доменом. Например,
eFootball покрывается `konami.net`, но также держит observed targets вроде
`pes22-prd-lb-1361062069.us-west-2.elb.amazonaws.com`. Если обновления
eFootball/KONAMI с LAN-устройства через Home Reality показывают стабильный
direct-out к точному S3 hostname, можно временно добавить именно этот hostname
как trial рядом с KONAMI targets. Не добавляйте широкие provider rules вроде
`amazonaws.com`, `s3.amazonaws.com`, `azurefd.net`, `edgekey.net` или
`cloudfront.net`: они утащат через VPS несвязанный трафик.

## Проверить домен

На роутере:

```sh
nslookup example.com 127.0.0.1
ipset test STEALTH_DOMAINS <resolved-ip>
iptables -t nat -S PREROUTING | grep <lan-redirect-port>
```

Expected:

- resolved IPv4 is in `STEALTH_DOMAINS`;
- LAN TCP REDIRECT rules for `STEALTH_DOMAINS` and `VPN_STATIC_NETS` exist;
- `VPN_DOMAINS` does not exist.

### Проверка после обновления каталога Google

Проверьте через DNS роутера оба хоста пакетов Antigravity, `us-central1-apt.pkg.dev` и `us-central1-yum.pkg.dev`. Оба суффикса должны присутствовать в `stealth-domains.json` и в `dnsmasq-vps-managed.conf.add`. Для каждого IPv4 из ответа выполните `ipset test STEALTH_DOMAINS` с этим адресом. Для `youtube.ru` проверьте наличие суффикса в `stealth-domains.json`. Запросы к нему по политике зоны `.ru` обслуживает обычный DNS-резолвер.

После выкладки запустите из корня репозитория проверки каналов.

```bash
./modules/ghostroute-health-monitor/bin/live-check --deploy-gate --no-log
bash modules/ghostroute-health-monitor/bin/channel-anyt-check
```

Для B Strict проверьте статус `channel_b_chain`. Команда `channel-anyt-check` сверяет выданные профили с настройками роутера и выполняет HTTPS-запрос с отдельным диагностическим профилем. Результаты проверки восьми клиентских профилей и доступности сервисов записаны в отчёте о выкладке. [Google domain coverage](google-domain-coverage.md#rollout-verification)

## Добавить статическую сеть

Статические сети нужны, если сервис устанавливает direct-IP соединения без
надёжного DNS-события.

```text
# configs/static-networks.txt
203.0.113.0/24
```

После deploy:

```text
br0 TCP     -> VPN_STATIC_NETS -> nat REDIRECT :<lan-redirect-port> -> sing-box -> Reality
br0 UDP/443 -> VPN_STATIC_NETS -> DROP -> client fallback to TCP
```

Проверка:

```sh
ipset test VPN_STATIC_NETS 203.0.113.1
iptables -t nat -S PREROUTING | grep VPN_STATIC_NETS
```

### Проверка доступа к VPS через домашний managed path

Для разовой проверки, блокирует ли домашний провайдер прямой SSH-доступ к
VPS, не добавляйте реальный адрес в tracked catalog. Запишите конкретный адрес
VPS как `/32` в gitignored-файл:

```text
# secrets/static-networks.local.txt
<hostkey_vps_ip>/32
```

`deploy.sh` и роль `stealth_routing` объединяют этот файл с публичным
`configs/static-networks.txt` в `VPN_STATIC_NETS`. После deploy проверяйте SSH
с клиента в домашней LAN/Wi-Fi, а не из самого роутера:

```bash
ssh -o ConnectTimeout=10 -p <ssh_port> <ssh_user>@<hostkey_vps_ip>
```

Если через LAN/Wi-Fi SSH начинает работать, а прямой путь с той же машины
тайм-аутится, проблема, вероятно, находится в домашнем ISP/его маршруте.
Удалите `/32` из local-файла и повторите deploy после проверки. Не добавляйте
широкие provider CIDR: они утащат через VPS посторонний трафик.

Важно: `VPN_STATIC_NETS` влияет на LAN/Wi-Fi forwarding. SSH-команды,
запущенные самим роутером, не являются эквивалентным тестом этого пути.

## Удалить домен или сеть

1. Удалите домен из `configs/dnsmasq-stealth.conf.add`.
2. Если удаляется CIDR, удалите его из `configs/static-networks.txt`.
3. Запустите deploy и verify.

Уже разрезолвленные IP могут оставаться в live `STEALTH_DOMAINS` до очистки
ipset, перезапуска или истечения.

## Auto-Discovery

`domain-auto-add.sh` каждый час анализирует DNS-лог и пишет auto-домены в:

```text
/jffs/configs/dnsmasq-autodiscovered.conf.add
```

Новая запись выглядит так:

```text
ipset=/auto-example.com/STEALTH_DOMAINS
```

Генератор проверяет имена и набор `STEALTH_DOMAINS` перед публикацией
LAN ipset-правил и правил sing-box. Запись должна содержать полное доменное
имя. Политика `auto-domain-boundaries.txt` исключает общие границы
автодобавления, сохраняя разрешённые имена сервисов под ними. Правила auto
также пропускают прямые исключения из `domains-no-vpn.txt`, их поддомены и
автоматические родительские записи, которые захватили бы прямое исключение.
При отсутствии файла границ генератор сохраняет действующие правила и
возвращает ошибку, если входной автокаталог содержит записи.

dnsmasq загружает проверенные правила из `dnsmasq-vps-managed.conf.add`.
Этот файл также содержит правила `server=` для managed DNS с отдельной
фильтрацией прямых исключений и российских DNS-зон. Добавление и очистка
пересобирают проекции перед их загрузкой. Команда `--reset` удаляет исходный
автокаталог и сразу пересобирает правила. Уже накопленные IPv4-записи могут
сохраняться до истечения их таймаута или планового восстановления ipset.

Запуск генератора с `--no-restart` обновляет файлы на диске. Изменения
dnsmasq вступают в силу при следующей штатной перезагрузке dnsmasq. Роль
`stealth_routing` пересобирает правила после установки каталогов и перед
штатной перезагрузкой dnsmasq. Если обновление завершилось ошибкой после
записи, проверьте файлы и примените
их через штатное управление затронутыми сервисами или восстановите
последнюю проверенную конфигурацию.

Скрипт больше не пишет `VPN_DOMAINS` и не генерирует `server=...@wgc1`.
Geo-probe по-прежнему может добавить домен, но только в `STEALTH_DOMAINS`.

Команды:

```bash
./modules/dns-catalog-intelligence/bin/domain-report
./modules/dns-catalog-intelligence/bin/domain-report --log
./modules/dns-catalog-intelligence/bin/domain-report --cleanup
./modules/dns-catalog-intelligence/bin/domain-report --candidates
```

### Обновление границ автодобавления

Роутер читает локальный снимок `configs/auto-domain-boundaries.txt`.
Этот список ограничивает только автоматические правила. В него входят
многокомпонентные суффиксы из разделов ICANN и PRIVATE
[Public Suffix List](https://publicsuffix.org/list/) и дополнительные общие
домены CDN. Однокомпонентное имя отклоняется отдельно. Для `*.example.invalid`
исключаются сама граница и один уровень над ней. Исключения PSL с префиксом
`!` не разрешают автоматическое расширение правила.

Чтобы обновить снимок, сохраните исходный файл PSL в локальный каталог
`reports/`. Из корня репозитория подготовьте отдельный файл для сравнения.

```bash
python3 modules/dns-catalog-intelligence/bin/build-auto-domain-boundaries \
  reports/public_suffix_list.dat > reports/auto-domain-boundaries.candidate.txt
diff -u configs/auto-domain-boundaries.txt reports/auto-domain-boundaries.candidate.txt
python3 modules/dns-catalog-intelligence/tests/test-auto-domain-boundaries.py
sh tests/test-autodiscovered-lan-ipset.sh
```

При невозможной дате или времени в метке версии генератор сообщит
`invalid PSL VERSION timestamp` и оставит выходной файл пустым.
Сверьте версию и SHA-256 исходника в заголовке, изучите изменения и проверьте
пересечение с локальным автокаталогом до замены снимка. При изменении
политики проверьте активные каналы, включая anyT. Если граница отсекает
нужный сервис, рассмотрите узкое правило для его проверенного имени.

## Cold Fallback

`wgc1_*` NVRAM сохранён, но нормальная эксплуатация держит `wgc1_enable=0`.
Аварийный возврат делается только вручную:

```sh
/jffs/scripts/emergency-enable-wgc1.sh --dry-run
/jffs/scripts/emergency-enable-wgc1.sh --enable
/jffs/scripts/emergency-enable-wgc1.sh --disable
```

`--enable` создаёт WireGuard traffic, поэтому не запускайте его для обычной
проверки.
