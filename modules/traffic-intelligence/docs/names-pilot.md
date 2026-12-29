# Traffic Intelligence · Optional five-hour name comparison

[По-русски](#ru) · [Diagnostics](opportunities.md) · [Quality policy](../../../docs/release-quality.md)

The router records short-lived metadata. The private analysis worker on the VPS
compares that evidence with the same verified flow bytes. Console, production DNS,
routing and the production application catalog have no input from this experiment.

| Offset | Optional observation | Limits |
| --- | --- | --- |
| 0–60 min | Native DNS after a fresh start-memory refusal | 12 slots, capture by second 25, 5 MiB peak RSS limit |
| 60–180 min | Selected Full-VPS UDP connection starts | 24 slots, selected leases and HTTPS destination only |
| 180–300 min | TCP TLS connection starts | 24 slots, existing event loop, netlink takes priority |
| 0–300 min | Offline catalog replay | A single revision for every comparison |

The guarded DNS observer keeps its normal admission policy. A late Python refusal,
a pressure stop during collection or a held production lock cannot launch a second
capture. The name observer checks the lease at both ends, stream identity and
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
   aggregate report privately. Only the mail and shared UDP estimates stop at
   the cutoff. The ordinary opportunities timer and the feed stay enabled.
4. Read `/opt/ghostroute-traffic-opportunities/current/vps/opportunities.sh names`
   on the VPS. The command returns a private JSON report and exits 2 for a stale
   unfinished run. `verifiedMain` counts polls reconciled against all ten byte
   fields. `completedShadow` counts usable observations. Inspect `missingMain`,
   `missingShadow`, `byPhase`, resource peaks and `io` (whole-device sectors and
   write operations since start). `catalogOnly` measures gains at fixed names.
   `combinedGain` includes those bytes and apps on extra names exactly once.
   Media estimates and network owners can overlap and remain separate. A phase
   needs three completed polls with eligible flows and at least 10 MiB each.
   Coverage here does not replace the daily 45%, 80% and 36% release gates.
5. The next poll confirms each slot. A rolling three-slot file permits retry.
   After five hours the reader winds down. The next timer run at least 12 minutes
   later closes the report. Access expires at 15 minutes even if the worker fails.
   Confirm the overlay is gone and the original policy and helper hashes match.
   For an early stop create the private supervisor's `stop` marker. On a reboot
   the RAM overlays disappear. To roll back the VPS atomically restore the
   previous diagnostic release and remove only the optional catalog hook.
   No automatic classification change follows the comparison.

<a id="ru"></a>

## Пятичасовая проверка распознавания

Роутер хранит в RAM только данные для сопоставления. VPS проверяет их на тех
же потоках, которые попали в основную статистику. Console продолжает читать
рабочие сводки. Эксперимент не меняет DNS, маршруты и каталог приложений в проде.

- Первый час нативный DNS-сборщик получает шанс только после подтверждённого
  отказа по памяти при запуске. К 25-й секунде окно закрыто. При позднем
  отказе Python и при остановке уже начатого захвата повторного запуска нет.
- Следующие два часа наблюдатель берёт начало UDP-соединений Full-VPS на
  стандартном порту HTTPS. Последние два часа он читает начало TCP/TLS.
  В обоих случаях основной учёт имеет приоритет.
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
на VPS. Общие таймеры продолжают работать, дополнительные оценки почты и
общих UDP-адресов прекращаются на выбранной границе.

Закрытый отчёт доступен через
`/opt/ghostroute-traffic-opportunities/current/vps/opportunities.sh names`.
В нём `verifiedMain` показывает сверенные основные интервалы из 60,
`completedShadow` — завершённые дополнительные замеры. Проверьте причины
пропусков, нагрузку, показатели диска целиком и разницу по каждому этапу.
`catalogOnly` учитывает прирост на ранее известных именах. `combinedGain`
включает этот прирост и новые приложения без повторного счёта. Оценки по
медиасетям и инфраструктуре вынесены отдельно. При малом объёме или пропусках
вывод о качестве ограничен. Порог допуска за сутки сохраняется.

Отчёт закрывается после последней сверки. Через 15 минут после окончания
доступ прекращается. Для досрочной остановки создайте файл `stop` в закрытом
каталоге пилота. Убедитесь, что исходные файлы и политика снова доступны
с прежними контрольными суммами. Для отката на VPS верните прежнюю ссылку
диагностики и уберите только дополнительный шаг обновления. Публикация новых
правил в проде требует отдельного решения оператора.
