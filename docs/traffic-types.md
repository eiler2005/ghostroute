# Traffic Intelligence · Типы трафика и уверенность / Traffic types and confidence

[English](#english) · [Архитектура платформы](architecture.md#observability-console-and-traffic-intelligence) · [Правила допуска](traffic-quality.md#release-decision)

## Русский

Раздел [Качество релиза](release-quality-ru.md) использует отдельные
подтверждения опросов и показывает историю в Console и CLI. Данные в
карточке Traffic Intelligence остаются диагностическими.

Откройте **Traffic Intelligence** на странице `/traffic` или `/m/traffic`.
Карточка относится ко всей LAN и последним девяти опросам текущего дня.
Фильтры страницы и выбранный клиент её не меняют. Сбор, передача
и анализ продолжаются при выключенном ноутбуке.

![Роутер передаёт наблюдения сборщику на VPS. Анализатор рассчитывает имена и типы, Console показывает сводку](assets/diagrams/ghostroute-traffic-types-ru.png)

### Как читать отчёт

1. **Имя назначения.** Какую долю всех измеренных байтов потоков (F)
   можно связать с конкретным именем (H)? Для выпуска нужно H/F ≥ 45%,
   цель 60%. Среди байтов с именем хотя бы 80% должны соответствовать
   клиентскому приложению из каталога (A/H). Вместе эти пороги гарантируют
   распознавание приложения минимум для 36% измеренных байтов (45% × 80%).
2. **Тип трафика.** Для какой доли F есть основания назвать категорию
   сервиса? В эту долю входят только высокая и средняя уверенность.
   Остальной трафик разбит на гипотезы и неизвестный тип. Для этой
   метрики порога выпуска нет.

Каждый байт относится к одной ячейке таблицы типов. Эти же байты участвуют
в оценке имён. Доли из двух расчётов нельзя складывать. Например, имя
сервера может быть известно, а категория отсутствовать в каталоге.
И наоборот, несколько имён одного приложения могут указывать на общий
тип без возможности выбрать одно имя.

| Уверенность | Основание | Что можно заключить |
| --- | --- | --- |
| Высокая | Точный ответ DNS для этого клиента и адреса, проверенная привязка к потоку и правило высокой уверенности | У сервиса есть устойчивая категория, например мессенджеры |
| Средняя | Подтверждённое имя соединения, сохранённая привязка DNS, правило средней уверенности или полное согласие кандидатов по семейству и типу | Категория подходит, но точное действие пользователя неизвестно |
| Гипотеза | [Устойчивый обмен с множеством узлов по UDP рядом с запросами STUN](traffic-quality.md#возможное-p2p-видео-и-проверка-webrtc) | Возможное P2P-видео. Один запрос, адрес или порт недостаточны |
| Неизвестно | Доказательств мало, данные расходятся или нет подходящего правила | Байты остаются в общем объёме |

Уровни выражают силу доказательств. Это не вероятности. Например, тип
«потоковое видео» обозначает категорию сервиса. Факт просмотра конкретного
ролика из такой метки не следует. Подтверждённые фоновые службы вынесены
отдельно и не увеличивают A. Проверка WebRTC остаётся локальной и ручной.

### Передачи между пирами и загрузки

На странице трафика **A/F** показывает, сколько всего измеренных байтов
связано с каталогом через подтверждённое имя. Если у 10 из 100 байтов есть
имя, а у 8 из этих 10 есть приложение, H/F равно 10%, A/H равно 80%,
A/F равно 8%. Даже большой обмен между пирами не меняет эти числа.
Console показывает малые доли с двумя знаками после запятой и ставит
`<0.01%` или `>99.99%` у границ. Только точные значения дают 0% и 100%.

[Классификатор на VPS](../modules/traffic-intelligence/lib/traffic-transfers.mjs)
работает с теми же девятью пятиминутными опросами. Роутер не собирает
дополнительных пакетов. Состояние анализа живёт только до конца расчёта.
Проверка на компьютере для работы сервиса не нужна.

| Тип | Что увидел анализатор | Уверенность |
| --- | --- | --- |
| P2P / Torrents | Устойчивый обмен с пиром, по тому же адресу и порту виден небольшой обмен по второму протоколу (TCP или UDP) | Средняя |
| Возможная передача между пирами | Крупный поток на высоком порту на фоне обмена со многими узлами. Связи по второму протоколу не видно | Низкая |
| Возможная крупная загрузка | Устойчивый TCP-поток, за интервал не менее 16 МиБ, входящих байтов не менее 95% | Низкая |
| Возможный VPN | За небольшим двусторонним обменом, похожим на [IKE](https://www.rfc-editor.org/rfc/rfc7296.html#section-2.23), следует крупный обмен UDP с тем же узлом в следующем опросе | Низкая |
| Сервисы видеоконференций и доставка обновлений | Проверенное имя соответствует существующему правилу сервиса. Оно не подтверждает конкретный звонок или установку | По источнику имени и правилу |

Для средней оценки P2P нужны три последовательных полных интервала
одного двустороннего соединения от 1 МиБ за интервал. В каждом проверяются
клиент, канал, адреса, порт, протокол, идентификатор потока и время старта.
Кроме того, минимум в трёх интервалах и более чем в половине серии должны
быть видны многочисленные короткие обмены с разными адресами и портами,
включая несколько узлов с обоими протоколами. В зачёт идут только такие
интервалы. Пороговые значения определены в коде. Это эвристика, она не
подтверждает содержимое файлов или конкретную программу.

DNS-ответы для того же клиента по адресу назначения, имена соединения,
конфликты, неполные данные и признаки STUN ограничивают этот расчёт.
Возможное P2P-видео учитывается отдельно. При выходе подтверждения за
границу окна оценка может снизиться. Доли соседних окон нельзя суммировать.
[Тесты](../modules/traffic-intelligence/tests/traffic-transfers.test.mjs)
проверяют границы окон, смешанную нагрузку и разделение клиентов.

### Оценка UDP-сервисов на VPS

В закрытом отчёте `intelligence.udpServices` и в команде статуса есть
отдельная оценка для тех же девяти опросов. Traffic Intelligence сверяет
исходную дельту с фактом. Для одиночного потока проверяет начало и идентификатор соединения,
отсутствие имён и конфликтов, оба направления передачи, сеть назначения
и медиапорт. Для оценки средней уверенности подходит только один сервис.
Общий адрес, порт HTTPS или совпадение с сетью сами по себе недостаточны.
Вызов, конкретный пользователь или содержимое передачи остаются неизвестны.

Роутер может объединить несколько соединений к одному адресу и порту.
У такой строки нет общего времени начала. Роутер сохраняет в существующем
статусе в RAM число строк последних полных опросов. `traffic-evidence`
передаёт в `flow_poll_counts` до девяти пар времени и количества. Для
групповой оценки число строк должно совпасть. В том же опросе нужно
независимое соединение того же клиента к тому же узлу по тому же маршруту
с проверенным DNS-именем этого сервиса. Противоречие, повтор группы,
усечение или отсутствие квитанции исключают оценку. Передача в обе стороны
проверяется для группы в целом. Имена отдельных соединений не переносятся.

`all` суммирует оценки по сервисам. `unknown` содержит остальные проверенные
безымянные дельты UDP, включая `ambiguous` при пересечении диапазонов.
Поле `grouped` при наличии показывает уже включённую в `all` часть групповых
оценок. Не прибавляйте её повторно. Одиночные строки без начала соединения
и неподтверждённые группы остаются вне этого разреза.
Все измеренные байты сохраняются в основном учёте. Оценки не меняют H/F,
A/H, типы трафика, критерии допуска, маршрутизацию и данные клиентов.

Служба на VPS ежедневно загружает открытые диапазоны
[Zoom Meetings](https://assets.zoom.us/docs/ipranges/ZoomMeetings.txt)
и [медиаслужб Teams](https://learn.microsoft.com/en-us/microsoft-365/networking/urls-and-ip-address-ranges).
Анализатор читает только локальный `media.json` без доступа к сети.
При ошибке загрузки предыдущий файл хранится с прежним сроком действия.
Через семь суток без обновления оценка недоступна. Настоящий ноль возможен
только при успешной проверке. Суммы соседних окон могут пересекаться.

На компьютере и телефоне Console показывает объёмы Zoom и Teams для всей
сети в карточке Traffic Intelligence. При недоступной оценке блок скрыт.
В карточках клиентов этих оценок нет.

### Почему у известного домена может не быть приложения

При каждой публикации Traffic Intelligence разбирает разницу H − A в
`intelligence.catalogGaps`. В `backgroundBytes` входят системные, фоновые
и исключённые обращения, в `providerBytes` общая инфраструктура, а в
`gapBytes` остальные кандидаты для проверки каталога. Сумма трёх групп и A
равна H. Неоднозначные и неподтверждённые имена остаются за пределами H.
В статусе видны только объёмы и доли. Сводка создаётся за один проход без
повторного чтения базы. Перекрывающиеся окна нельзя суммировать.

Если известен только общий адрес API объектного хранилища, относите такие
байты к общей инфраструктуре. Явная системная или фоновая метка сохраняет
приоритет. Название службы хранения не позволяет определить приложение,
запустившее передачу. Даже название продукта в имени арендатора не даёт
зачёта приложения. Подтверждённое имя и объём передачи сохраняются.

В Console на компьютере и телефоне график делит H на четыре группы.
Это приложения из каталога, общая инфраструктура и CDN, фоновые и
системные службы, остальные имена. Доли посчитаны от H за одно окно
по всей сети. При H = 0, отсутствии разбивки или несовпадении суммы
с H график скрыт. Разбивку нельзя прибавлять к общему объёму или к
оценке сетей для трафика без имени.

Сочетание `dns` внутри буквенно-цифрового идентификатора сервера само
по себе не означает работу службы DNS. Метка на границе слова, например
`dns64` или `secure-dns`, по-прежнему исключает зачёт приложения.
Если общий признак фона от старого считывателя вызван только суффиксом CDN,
подтверждённое совпадение с таким суффиксом в каталоге даёт категорию
«Общая инфраструктура». Метки системных служб и телеметрии сохраняют
приоритет. Такое уточнение категории не добавляет байтов приложению.

Для [закрытого списка ста имён за 1–7 суток](../modules/traffic-intelligence/README.md#private-catalog-review)
используйте отдельную команду. Храните отчёт только в закрытом каталоге.
Новый кандидат требует проверки владельца, общих сетей доставки,
телеметрии и ложных совпадений. При сравнении применяйте обе версии
каталога к одной выборке. Результат по сохранённым данным не заменяет
проверку свежести и полноты опросов.

### Как обновляется сводка

В [режиме v2](../modules/traffic-observatory/docs/traffic-intelligence-v2.md#русский)
у общей карточки и клиента одно диагностическое окно. Входящие и исходящие
байты уже включены в объём потоков. Подтверждённое имя, приложение, тип и
сеть назначения отвечают на разные вопросы. Группа сети описывает часть
трафика без имени и не прибавляется к общему объёму. Признак возможного
QUIC не устанавливает приложение, сайт или вид контента.

1. Раз в пять минут штатный сборщик роутера обновляет ограниченные окна
   LAN и DNS в RAM. После перезагрузки часть истории может исчезнуть.
   Дополнительных заданий cron, журналов на USB и изменений маршрутов нет.
2. Сборщик Console на VPS получает данные через существующий ограниченный
   канал. При полном обновлении он сохраняет два снимка с одной отметкой
   времени, `traffic-facts` v3 и исходный `traffic-evidence`. Опрос роутера
   и обновление карточки могут происходить в разное время. Время успешного
   полного сбора входит в штатный интервал 15 минут. Минимальная пауза
   составляет три минуты. После ошибки, пропуска или работы не менее
   15 минут действует полная пауза. [Примеры расписания](traffic-publication.md#как-читать-время).
   При совместном сборе Console сначала заканчивает независимые проверки
   и последним запрашивает трафик. Так пара меньше времени ждёт записи.
   Порядок публикации сохраняется. Для приёмки от последнего измерения
   до проверки должно пройти не более десяти минут. Длительная обработка
   на VPS всё ещё может привести к статусу `insufficient`.
3. Раз в минуту отдельный контейнер Traffic Intelligence на VPS проверяет
   наличие новой пары [пятиминутного цикла](traffic-publication.md#ru),
   независимого от полного сбора. Он работает без сети и без ключей роутера. Снимки
   доступны только для чтения. Процесс проверяет источник, период,
   идентификаторы и суммы байтов. Обе оценки используют одни и те же дельты
   потоков. Счётчики устройств и WAN в них не суммируются.
4. Console читает только готовую сводку для карточки. При неполной паре
   анализатор ждёт. Ошибка обработки сохраняет предыдущий результат
   и отмечается отдельно. При отсутствии замеров за 10 минут появляется
   предупреждение. Когда снимок или замер старше 45 минут, диагностика
   устарела. Смотрите на время замера даже при свежем времени обработки.

В [карточке клиента](../modules/ghostroute-console/docs/client-traffic-ru.md)
выбранный период может отличаться от окна общей сводки. Сравнивайте окна
по непересекающимся интервалам. Старые записи без времени начала и ключа
потока ограничивают повторную привязку DNS после ротации. Сводка за ночь,
построенная из последнего снимка, может потерять ранние подтверждения.

Проверка допуска требует девяти свежих опросов. После полуночи их может
быть мало. Низкое покрытие и нехватка данных не мешают увидеть диагностику.
Она не заменяет штатный учёт и не даёт разрешения на выпуск сборщика.
Для допуска заново выполните `./tests/run-traffic.sh --quality --summary ru`.
Только `pass` подтверждает проверенное окно и источник. Для замены сборщика
нужны также [независимая сверка и проверенный откат](traffic-quality.md#release-decision).

### Измерения на Dashboard

У трёх чисел на главной странице разные источники и время обновления.

| Показатель | Какие байты входят |
| --- | --- |
| **Internet (WAN)** | Приём и передача на внешнем интерфейсе. Включает службы роутера. При ретрансляции через домашний роутер оба пересечения WAN входят в сумму. |
| **Route split** | Учтённый объём устройств и профилей по маршрутам. Ускоренные соединения могут обходить часть счётчиков. В **Unknown** уже входят измеренные байты с неизвестным маршрутом. |
| **Flow sample** | Потоки за выбранный период, включая соединения без имени. Доля подписанных назначений равна их байтам, делённым на весь объём этой же выборки. |

Например, при 32 ГиБ на WAN, 4 ГиБ по счётчикам клиентов и 6 ГиБ
с именем из 10 ГиБ потоков доля составляет **60%**. Из этих чисел
нельзя определить долю распознанного WAN. Выборки пересекаются.
Удалённый трафик без подтверждённого профиля показан отдельно за сегодня,
если он был в той же сводке, что и WAN. Его нельзя прибавлять к клиентам
или приписывать конкретному устройству.

На VPS [библиотека Traffic Intelligence](../modules/traffic-intelligence/README.md)
готовит данные в существующей базе через единственный процесс записи.
Console показывает результат. Метка **Prepared** указывает время расчёта.
Для старой сводки библиотека восстанавливает долю по сохранённой паре
счётчиков выборки. При отсутствии пары или нулевом объёме процент недоступен.
Обнуление базы удалит историю и не восстановит пропущенные измерения.
Для проверки допуска используйте свежие доказательства из девяти опросов.

В понедельник сравните **Today** и **Week** с одинаковым фильтром и временем
подготовки. Первого числа это же можно сделать для **Today** и **Month**.
У измеренных клиентов должны совпадать суммы по устройствам, каналам
и маршрутам. Приоритет счётчика действует отдельно за каждые московские
сутки. История до появления дневных счётчиков опирается на сохранённые
факты. Сводка без привязки к устройствам доступна только за сегодня.

### Проверка стабильности

После обновления запишите время начала наблюдения. Через 5–8 часов
проверьте несколько полных циклов, затем повторите проверку за сутки,
включая часы активного использования. Достаточно штатного сбора.
Дополнительный пилот и постоянно включённый ноутбук не нужны.

1. **Дошли ли данные?** Сравните с предыдущим циклом время последнего замера,
   общую отметку времени двух снимков и время обработки на VPS. В журнале сборщика
   отдельно проверьте ошибки. При отказе отчёта здоровья трафик может
   обновиться, а полный цикл останется с ошибкой. Если обновилось только
   время обработки, проверьте исходные замеры.
2. **Свежи ли замеры?** При проверке допуска и снимок, и последний
   замер должны укладываться в 10 минут включительно.
   Более старые данные дают `insufficient` даже при высоких
   процентах. Задержка между публикациями сама по себе не доказывает
   пропуск опроса на роутере. Проверьте последовательность замеров.
3. **Сохраняется ли покрытие?** Сопоставьте последние девять опросов
   с [полным часом](traffic-quality.md#час-по-данным-штатного-сборщика).
   Из 13 отметок первая задаёт начало часа, в сумму входят 12 приращений.
   Для длинного периода берите непересекающиеся интервалы одного источника,
   складывайте байты и заново вычисляйте H/F и A/H. Разделяйте дни по
   московской полуночи. Указывайте пропуски. `pass` относится только к
   проверенному окну. `below_minimum` означает, что измерений достаточно,
   но хотя бы один порог не достигнут.
4. **Сходятся ли байты?** Для одного клиента и периода сверяйте идентификаторы
   записей и суммы по направлениям с `traffic-facts` v3. Счётчики устройств,
   WAN и LAN могут пересекаться. Отсутствие измерения нельзя считать нулём.
   Отдельно сравните минимум `MemAvailable`, объём и число операций
   [записи на USB](../modules/traffic-observatory/docs/usb-polling-ru.md)
   за равные интервалы без перезагрузок и сбросов счётчиков.

В [истории за день](../modules/ghostroute-console/docs/traffic-coverage-history.md)
смотрите `identifiedPct` и `appsOfIdentifiedPct`. Поле `appsOfNamedPct`
учитывает только имена из DNS. История может включать менее точные
связи с DNS. Пустой интервал возможен и при отсутствии трафика.

Повторные пропуски, дубли или расхождение сумм разберите сразу.
Сохраните границы окна и причину сбоя в закрытом отчёте. При низком
покрытии сначала проверьте вклад крупных потоков без имени.

### Эксплуатация на VPS

Запуск и возврат описаны [ниже](#operations). На VPS команда
`docker exec ghostroute-traffic-intelligence node bin/traffic-watch.mjs status /out ru`
показывает возраст снимка и замера. В каталоге `traffic-types` данных Console
хранится приватный файл `latest.json`, при сбое появляется `watch-state.json`.
В истории остаётся до 672 сводок за семь дней. Окна пересекаются, поэтому
нельзя суммировать их объёмы. Остановка анализатора сохраняет сбор на
роутере и прежние данные Console. Для возврата запустите `vps/activate.sh`
из каталога предыдущей проверенной версии на VPS. Дождитесь нового времени
замера в карточке. Не очищайте данные Console для отката.

## English

[Release Quality](release-quality.md) uses separate sampler receipts for
history in Console and the CLI. The Traffic Intelligence card remains a
diagnostic view.

Open **Traffic Intelligence** on `/traffic` or `/m/traffic`. The card covers
the whole LAN over the latest nine polls of the current day. Page filters
and client selection do not change it. Collection and analysis continue
when the operator laptop is off.

![Router observations reach the VPS collector. Traffic Intelligence computes types and names for Console](assets/diagrams/ghostroute-traffic-types-en.png)

### Interpreting the report

**Destination names** measure how many observed flow bytes (F) have a
verified name (H). Release requires H/F ≥ 45%, with a target of 60%.
Client applications from the catalog (A) must cover at least 80% of H.
Together these thresholds guarantee at least 36% of F (45% × 80%).

**Traffic types** measure the share of F with a high or medium confidence
service category. Hypotheses and unknown types are shown separately.
There is no type threshold for release. Each byte occupies exactly one
type and confidence cell. The same bytes contribute to the separate
name calculation. Never sum the two coverage percentages.

| Confidence | Evidence | Interpretation |
| --- | --- | --- |
| High | Exact client DNS answer, verified flow link and a high confidence rule | A well supported service category, such as messaging |
| Medium | Verified connection host, retained DNS link, medium confidence rule or all eligible names agreeing on both family and category | A service type may be known even when the exact name is ambiguous |
| Low | [Repeated UDP fanout with fresh STUN lookups](traffic-quality.md#possible-p2p-video-and-webrtc) | Possible P2P video. A single query, address or port is insufficient |
| Unknown | Insufficient or conflicting evidence, or no eligible rule | The measured bytes remain in the total |

Levels describe evidence strength. They carry no numeric probability.
A service category cannot establish a particular user action. A verified
background service can have a type without adding client application bytes.
WebRTC verification remains an optional manual check on the Mac.

### Peer transfers and downloads

On the traffic page **A/F** is the share of all measured bytes linked to
a catalog app through a verified name. For example, 10 named bytes out
of 100 with an app for 8 of the 10 give H/F of 10%, A/H of 80% and A/F of
8%. A large peer transfer leaves those numbers intact.
Console shows small shares to two decimal places, using `<0.01%` or
`>99.99%` at the edges. Only exact values display as 0% or 100%.

The [VPS classifier](../modules/traffic-intelligence/lib/traffic-transfers.mjs)
uses the same nine five-minute polls. It requires no additional router
capture or computer. Its working state lasts for one calculation.

| Type | Evidence | Confidence |
| --- | --- | --- |
| P2P / Torrents | A sustained exchange with a peer and a small exchange over the other transport (TCP or UDP) at that exact address and port | Medium |
| Possible peer transfer | A large high-port flow amid extensive peer activity without a matching second transport | Low |
| Possible bulk download | A sustained TCP stream with at least 16 MiB in a poll and at least 95% inbound | Low |
| Possible VPN | A small bidirectional [IKE-like exchange](https://www.rfc-editor.org/rfc/rfc7296.html#section-2.23) followed by a large UDP exchange with that same peer in the next poll | Low |
| Conferencing services and software delivery | A verified name matches an existing service rule. A specific call or installation remains unproven | Depends on the rule and name evidence |

Medium P2P requires at least three consecutive complete intervals on a
single bidirectional stream with at least 1 MiB per poll. The client,
channel, addresses, port, transport, stream key and start time must match.
At least three polls and a majority of the series must also show many
small exchanges with diverse addresses and ports, including several
dual-transport peers. Only those dense polls earn peer credit. See the
implementation for the exact thresholds. This heuristic cannot identify a
specific program or file.

Same-client DNS answers for the destination, connection names, conflicting
evidence, incomplete observations and STUN signals limit these estimates.
Possible P2P video is separate. Confidence can fall as corroboration leaves
the window. Never add overlapping reports. The [tests](../modules/traffic-intelligence/tests/traffic-transfers.test.mjs)
cover window boundaries, concurrent activity and client isolation.

### UDP service estimates on the VPS

The private `intelligence.udpServices` object and operator status cover the
same nine polls as the base check. Traffic Intelligence verifies each delta
against its original sample. Single streams require a connection start, stable stream
identity, no name or conflicting evidence, bidirectional bytes and a unique
service range with a matching media port. An address or HTTPS port alone
cannot identify a service. Medium confidence cannot prove a call, the
person behind a device or the content of a transfer.

The router can combine connections to the same endpoint. The group has
no single start time. The existing RAM status carries counts for complete
polls. `traffic-evidence` publishes up to nine timestamp and count pairs
as `flow_poll_counts`. A group requires a matching count and a separate
stream with verified DNS evidence for the same service, client, endpoint,
route and poll. Conflicts, duplicate groups, clipping or a missing receipt
prevent attribution. Direction checks apply to the group as a whole.
The worker never copies a peer's name onto a group.

`all` sums service estimates. `unknown` contains other qualified unnamed UDP
deltas, including `ambiguous` for overlapping ranges. Optional `grouped`
totals are a subset of `all`. Never add them twice. Single streams without
starts and unverified groups stay outside this breakdown. Every measured byte stays
in the base accounting. Estimates leave H/F, A/H, traffic types, release
criteria, routing and client records unchanged.

The daily host updater downloads public
[Zoom Meetings ranges](https://assets.zoom.us/docs/ipranges/ZoomMeetings.txt)
and [Teams media endpoints](https://learn.microsoft.com/en-us/microsoft-365/networking/urls-and-ip-address-ranges).
The isolated worker reads only local `media.json`. A refresh failure preserves
the previous file and expiry. After seven days the estimate is unavailable.
Only a successful check can report zero. Consecutive windows can overlap.

Console shows network-wide estimates for Zoom and Teams on both desktop
and mobile Traffic Intelligence cards. The section is hidden when estimates
are unavailable and is never part of a client breakdown.

### Why a verified domain can lack an application

At publication time Traffic Intelligence partitions H − A into
`intelligence.catalogGaps`. Background, system and excluded traffic goes
to `backgroundBytes`, shared infrastructure to `providerBytes`, and the
remaining review candidates to `gapBytes`. These three totals plus A must
equal H. Ambiguous and unverified names stay outside H. The operator status
shows amounts and shares only. The worker needs no extra database scan.
Do not sum overlapping windows.

When the only evidence is a recognized shared object storage API hostname,
count the bytes as shared infrastructure. Explicit system or background
evidence still takes priority. A storage endpoint cannot identify which app
initiated a transfer. Even a product label in a tenant name earns no app
credit. The verified name and measured bytes stay intact.

The desktop and mobile Console chart partitions H into catalog apps, shared
infrastructure and CDN, background and system services, and other names.
Shares use H in one network-wide window. The chart stays hidden when H is
zero, the breakdown is missing or the bytes do not reconcile. Never add
these groups to the total or to network estimates for unnamed traffic.

The letters `dns` inside an alphanumeric server identifier alone do not
establish a DNS service. Service markers at a boundary, such as `dns64`
and `secure-dns`, still veto app credit. When a CDN suffix alone caused the
legacy reader's background label, an exact catalog suffix match puts those
bytes in shared infrastructure. System and telemetry evidence still takes
precedence. Recategorizing these bytes cannot increase app credit.

Use the [private one-to-seven-day ranking](../modules/traffic-intelligence/README.md#private-catalog-review)
for the top 100 candidates. Keep the report private. Check ownership,
shared infrastructure, telemetry and lookalikes before adding a rule.
Compare both catalogs against the same sample. Retained history cannot
replace freshness and completeness checks on new polls.

### Collection and release

The [v2 view](../modules/traffic-observatory/docs/traffic-intelligence-v2.md#english)
uses a single diagnostic window for the LAN and client details. Download
and upload already form the flow total. Name, application, traffic type and
network ownership are distinct measures. Network groups cover a subset of
unnamed bytes. Never add them to flow totals. A possible QUIC signal alone
cannot identify an application, a site or the content.

1. The regular router readers update bounded LAN and DNS windows in RAM
   every five minutes. Reboots can lose recent data. No additional router
   process, USB journal, schedule or routing change is required.
2. The Console collector on the VPS retrieves observations over the existing
   restricted channel. A full update publishes paired `traffic-facts` v3 and
   `traffic-evidence` snapshots with the same timestamp. A successful full
   run counts toward the default 15-minute interval with at least three
   minutes of rest. A failure, skip or run lasting at least the interval
   gets the full pause. See [timing examples](traffic-publication.md#reading-the-timestamps).
   With combined collection enabled, Console runs independent checks first
   and requests traffic last to shorten the wait before storage. Snapshot
   publication order stays the same. Acceptance requires a measurement no
   more than ten minutes old at validation time. Slow VPS processing can
   still produce an `insufficient` result.
3. Once a minute an isolated Traffic Intelligence container checks for a
   new pair from the independent [five-minute publisher](traffic-publication.md).
   It has read-only snapshot access, no network and no router
   credentials. It validates sources, intervals, identifiers and counters.
   Both measures use the same flow deltas. Device and WAN totals stay separate.
4. The Console card reads the prepared aggregate. An incomplete pair waits.
   Processing errors preserve the last result and record a failure. Check
   the last observation as well as publication time. A gap over ten minutes
   warrants a warning. A snapshot or observation over 45 minutes old is stale.

The [client panel](../modules/ghostroute-console/docs/client-traffic.md)
can cover a different period from the LAN summary. Use disjoint intervals
for totals. A legacy sample without connection start and stream key limits
DNS continuity after rotation. Recomputing a whole night from the last
snapshot can lose earlier evidence.

Diagnostics continue when coverage is low or there are too few polls,
especially after midnight. Run `./tests/run-traffic.sh --quality --summary en`
for a fresh release decision. Only `pass` satisfies this check for that source
and window. Replacing accounting still requires [independent controls and
rollback](traffic-quality.md#release-decision).

### Dashboard measurements

The home page shows three measurements with separate sources and update times.

| Reading | Bytes included |
| --- | --- |
| **Internet (WAN)** | Receive and transmit increments at the provider interface, including router services. Relaying through the home router can cross WAN twice. |
| **Route split** | Measured device and profile volumes by route. Acceleration can bypass some counters. **Unknown** already includes measured bytes with an unresolved route. |
| **Flow sample** | Observed flows over the selected period, including flows without names. Destination label coverage divides labelled bytes by all bytes in that same sample. |

For example, with 32 GiB at WAN, 4 GiB on client counters and 6 GiB labelled
out of 10 GiB of flows, label coverage is **60%**. The share of identified
WAN traffic cannot be inferred. The sources overlap. Remote traffic without
a confirmed profile appears separately for today when it comes from the
same summary as WAN. Do not assign it to a device or add it to client totals.

The [Traffic Intelligence library](../modules/traffic-intelligence/README.md)
prepares data through the existing SQLite writer on the VPS. Console displays
the result. **Prepared** gives the computation time. For older snapshots the
library derives the ratio from retained detail totals. Missing inputs or a
zero denominator leave the percentage unavailable. Resetting the database
would discard history without recovering missing observations. Use fresh
evidence from nine polls for the separate release check.

On Mondays compare **Today** and **Week** using the same filter and
publication time. On the first day of a month compare **Today** and **Month**.
Measured totals by device, channel and route must agree. Counter precedence
is scoped to a single Moscow day. History from before daily counter
selection uses retained facts. A summary with no client ownership can
only supply today's unfiltered view.

### Stability checks

Record the start time after an update. Review several full cycles after
5–8 hours, then check a full day including busy periods. Regular collection
continues without an extra pilot or an operator laptop.

1. **Did the data arrive?** Compare the last observation, the shared timestamp
   of the snapshot pair and the VPS processing time with the previous cycle.
   Check collector errors separately. A failed health report can leave a
   valid traffic publication alongside a partial run. If only processing
   time advances, check the source observations.
2. **Is the data fresh?** At validation time both the snapshot and the last
   observation must be at most ten minutes old. Exactly ten minutes qualifies.
   Older data yields `insufficient` even with high coverage. A delay between
   publications alone cannot establish a missed router poll. Check the
   observation sequence.
3. **Does coverage hold?** Compare the last nine polls with a
   [fixed hour](traffic-quality.md#one-hour-from-the-regular-collector).
   The first of 13 polls sets the baseline. Count the next 12 increments.
   For longer periods sum bytes over disjoint intervals from the same
   source and recompute H/F and A/H. Split days at Moscow midnight and
   record gaps. A `pass` applies only to its window. A `below_minimum`
   result means sufficient observations but at least one missed threshold.
4. **Do the bytes reconcile?** For the same client and period compare record
   IDs and directional byte totals with `traffic-facts` v3. Device, WAN and
   LAN counters can overlap. Keep missing measurements distinct from zero.
   Separately compare minimum `MemAvailable`, [USB write volume and operation
   count](../modules/traffic-observatory/docs/usb-polling.md) over equal
   intervals without reboots or counter resets.

In [daily history](../modules/ghostroute-console/docs/traffic-coverage-history.md)
use `identifiedPct` and `appsOfIdentifiedPct`. The `appsOfNamedPct`
field covers DNS names only. History can include weaker DNS matches.
An empty slot can also mean there was no traffic.

Investigate recurring gaps, duplicates or mismatched totals immediately.
Keep window boundaries and the failure reason in a private report. For low
coverage, check how much of the volume came from large unnamed flows first.

### Operations

Check the [feed and rollback requirements](traffic-publication.md#installation-and-rollback)
before switching consumers. Use a tested, committed checkout with the existing combined Console
collector. From the repository root run the offline suite before installing
the analyzer. Deploy the Console card separately with the
[UI release procedure](../modules/ghostroute-console/docs/operator-runbook.md).

```sh
./tests/run-traffic.sh --coverage
cd ansible
ansible-playbook -i inventory/stealth.yml -e @secrets/stealth.yml ../modules/traffic-intelligence/vps/deploy.yml
```

The analyzer pins the local Console runtime image under a version tag.
It uses up to half a CPU and 1152 MiB of memory with no swap. One worker
handles a new pair with a 45-second timeout. The input limit is 384 MiB
per pair. An oversized or failed generation does not trigger a retry loop.
The next generation resumes processing. Inspect status on the VPS.

```sh
docker exec ghostroute-traffic-intelligence node bin/traffic-watch.mjs status /out en
```

Console data subdirectory `traffic-types` holds private `latest.json`,
a single generation-matched `clients.json`,
a failure marker `watch-state.json` when needed and up to 672 reports over
seven days. Overlapping windows must never be added together. The aggregate
is diagnostic only. The existing accounting database remains authoritative.

Activation tests a temporary output first. A failed health check restores
the preceding analyzer or removes a failed first installation. To stop only
the analyzer run `docker stop ghostroute-traffic-intelligence`. To restore a
tested release, run `sh vps/activate.sh` from its directory under
`/opt/ghostroute-traffic-intelligence/releases/` on the VPS. Verify container
health and a new observation time after the next full publication.
Preserve existing data and use the UI runbook for a separate Console rollback.

## JSON

```bash
./tests/run-traffic.sh --quality
```

| `coverage.trafficTypes` | Значение / Meaning |
| --- | --- |
| `typedBytes`, `typedPct` | Высокая + средняя / High + medium |
| `tentativeBytes`, `tentativePct` | Только гипотезы / Low only |
| `unknownBytes`, `unknownPct` | Неизвестно / Unknown |
| `byConfidence` | Байты по уровню / Bytes by confidence |
| `byType` | Байты по типу и уровню / Bytes by type and confidence |

`typedBytes + tentativeBytes + unknownBytes = coverage.flowBytes`.
При нулевом объёме доли равны `null`. При проверке допуска сравниваются
целые байты до округления. Для сохранённого отчёта используйте команду
ниже. Она служит только для диагностики.

Percentages are `null` for zero volume. Thresholds compare whole bytes before
rounding. The following command reads a private saved v3 report with evidence
for diagnostics only. Use `--summary ru` for Russian. Omit `--summary en` for
JSON with `trafficTypes` at the top level.

```bash
node modules/traffic-intelligence/bin/traffic-coverage.mjs --summary en < "$private/facts.json"
```

[Код расчёта / Calculation](../modules/traffic-intelligence/lib/traffic-coverage.mjs) ·
[Проверка имён / Name evidence](../modules/traffic-intelligence/lib/traffic-name-evidence.mjs) ·
[Пороговые проверки / Thresholds](traffic-quality.md#measurement-contract)
