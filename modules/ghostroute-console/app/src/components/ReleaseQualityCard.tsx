import { bytes } from "@/components/Widgets";
import type { ReleaseQualityModel } from "@/lib/server/selectors/traffic-intelligence";

type Period = ReleaseQualityModel["periods"][number];
const metrics = ["domains", "applications"] as const;

const reasons = new Map([
  ["poll_gap", ["Missing or irregular polls", "Пропуски или сбой интервалов опроса"]],
  ["stale_or_future", ["Invalid sample time", "Неверное время наблюдения"]],
  ["poll_limit", ["Sample limit reached", "Достигнут лимит наблюдений"]],
  ["low_volume", ["Low traffic volume", "Мало трафика"]],
  ["missing_receipts", ["Missing receipts", "Нет подтверждений сбора"]],
  ["receipt_mismatch", ["Receipts do not match", "Подтверждения сбора не совпадают"]],
  ["duplicate_poll", ["Duplicate poll", "Повторный опрос"]],
  ["invalid_totals", ["Inconsistent totals", "Итоги не сходятся"]],
  ["unknown_revision", ["Unknown revision", "Неизвестная версия"]],
  ["warming_up", ["Waiting for nine polls on this release", "Ожидаем девять опросов новой версии"]],
]);

// Keep gaps and release boundaries visible. Only scale the points supplied by Traffic Intelligence.
type Metric = "domains" | "applications" | "appTotal" | "unknownShare" | "infrastructureShare" |
  "processingMs" | "collectorShare" | "completeness";
type Point = { at: string; release?: string } & Partial<Record<Metric, number | null>>;
const colors: Partial<Record<Metric, string>> = { appTotal: "#79bfff", unknownShare: "#ffbd69",
  infrastructureShare: "#79bfff", collectorShare: "#79bfff", completeness: "#62e6bc", processingMs: "#ffbd69" };
function Plot({ period, label, keys, events, limit = 100, activity = false }: {
  period: Period; label: string; keys: readonly Metric[]; events?: ReleaseQualityModel["events"];
  limit?: number; activity?: boolean;
}) {
  const points: Point[] = activity ? period.activity : period.points;
  if (!points.some(row => keys.some(key => row[key] != null))) return <p>—</p>;
  const start = Date.parse(points[0].at);
  const end = Date.parse(points[points.length - 1].at);
  const x = (time: number) => end > start ? 600 * (time - start) / (end - start) : 300;
  const maxGap = period.days === 1 ? 5.5 * 60_000 : 1.5 * 86_400_000;
  return (
    <svg viewBox="-4 -4 608 108" width="100%" height="100" preserveAspectRatio="none" role="img" aria-label={label}>
      <path d="M0 0H600 M0 50H600 M0 100H600" fill="none" stroke="var(--line, #30353b)" />
      {events?.filter(e => e.time >= start && e.time <= end).map((e, i) => (
        <line key={i} x1={x(e.time)} x2={x(e.time)} y1="0" y2="100" strokeDasharray="4 3"
          data-event={e.kind} stroke={e.kind === "activation" ? "#79bfff" : e.kind === "catalog" ? "#ffbd69" :
            e.kind === "recovered" ? "#62e6bc" : "#ff8080"}>
          <title>{`${e.kind} · ${new Date(e.time).toISOString()}`}</title>
        </line>
      ))}
      {keys.map(key => {
        const path = points.map((point, index) => {
          const value = point[key];
          if (value == null) return "";
          const previous = points[index - 1];
          const join = previous?.[key] != null && previous.release === point.release
            && Date.parse(point.at) - Date.parse(previous.at) <= maxGap;
          return `${join ? "L" : "M"}${x(Date.parse(point.at)).toFixed(1)} ${(100 - value * 100 / limit).toFixed(1)}${join ? "" : "h.01"}`;
        }).join("");
        return path && <path key={key} data-metric={key} d={path} fill="none" stroke={colors[key] ?? "currentColor"}
          strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />;
      })}
    </svg>
  );
}

function NamedTrafficMix({ period, ru }: { period: Period; ru: boolean }) {
  const groups = period.namedTraffic;
  if (!groups || period.namedBytes == null) return null;
  const rows = [
    ["apps", ru ? "Приложения" : "Apps"],
    ["shared", ru ? "Общие сети и CDN" : "Shared infrastructure / CDN"],
    ["background", ru ? "Фоновые службы" : "Background services"],
    ["other", ru ? "Без приложения" : "Other named traffic"],
  ] as const;
  const percent = new Intl.NumberFormat(ru ? "ru" : "en", { style: "percent", maximumFractionDigits: 2 });
  const title = ru ? "Трафик с доменом" : "Named traffic";
  const recent = period.days === 1;
  return (
    <section className="quality-mix" aria-label={title} data-quality-mix={period.days}>
      <div className="mix-heading">
        <h3>{title}</h3>
        <b>{bytes(period.namedBytes)}</b>
        {recent && <span>{ru ? "24 ч · Вся сеть" : "24h · Whole network"}
          {period.expected != null && ` · ${period.polls}/${period.expected} ${ru ? "опросов" : "polls"}`}</span>}
      </div>
      <div className="mix-bar" aria-hidden="true">
        {rows.map(([key]) => <span key={key} data-color={key} style={{ flexGrow: groups[key].share }} />)}
      </div>
      <dl>
        {rows.map(([key, label]) => (
          <div key={key} data-bucket={key}>
            <dt><i data-color={key} aria-hidden="true" />{label}</dt>
            <dd>{bytes(groups[key].bytes)} <span>· {percent.format(groups[key].share)}</span></dd>
          </div>
        ))}
      </dl>
      {recent && <p>{ru
        ? "Здесь учтены только полные опросы. Доли рассчитаны от трафика с подтверждённым доменом. Общие сети и фоновые службы учитываются отдельно от приложений."
        : "Only complete polls are included here. Shares use traffic with a verified domain. Shared infrastructure and background services count separately from apps."}</p>}
    </section>
  );
}

export function ReleaseQualityCard({ report: model, ru }: { report: ReleaseQualityModel | null; ru: boolean }) {
  const t = (en: string, russian: string) => ru ? russian : en;
  const number = new Intl.NumberFormat(ru ? "ru" : "en", { maximumFractionDigits: 2 });
  const percent = (n?: number | null) => n == null ? "—" : number.format(n) + "%";
  const duration = (ms?: number | null) => ms == null ? "—" : number.format(ms / 1000) + t(" s", " с");
  const pp = (n: number | null) => n == null ? "—" : (n > 0 ? "+" : "") + number.format(n) + t(" pp", " п. п.");
  const title = t("Release Quality", "Качество релиза");
  if (!model) return (
    <section className="release-quality" lang={ru ? "ru" : "en"} aria-label={title}>
      <h2>{title}</h2>
      <p>{t("Release report unavailable. Waiting for verified observations.", "Отчёт недоступен. Ожидаются проверенные наблюдения.")}</p>
    </section>
  );
  const { quality, current, freshness, failure, versions, trend, comparison, nativeHour, volume } = model;
  const status = {
    pass: t("Pass", "Норма"), below_minimum: t("Below minimum", "Ниже минимума"),
    insufficient: t("Insufficient data", "Мало данных"), invalid: t("Invalid", "Ошибка данных"),
    unavailable: t("Unavailable", "Недоступно"),
  };
  const age = {
    fresh: t("Fresh", "Актуально"), delayed: t("Delayed", "Задержка"),
    stale: t("Stale", "Данные устарели"), failed: t("Update failed", "Ошибка обновления"),
  };
  const failureText = {
    snapshot: t("Invalid snapshot", "Ошибка снимка"), timeout: t("Processing timed out", "Превышено время обработки"),
    worker: t("Processor stopped", "Обработка остановлена"), io: t("Source unavailable", "Источник недоступен"),
  };
  const names = { domains: t("Domains", "Домены"), applications: t("Apps", "Приложения") };
  const scope = t("Excluding background and shared infrastructure", "Без фона и общей инфраструктуры");
  const states = {
    normal: t("Stable", "Стабильно"), provisional: t("Possible drop", "Возможное падение"),
    confirmed: t("Confirmed drop", "Падение подтверждено"), recovering: t("Recovering", "Восстанавливается"),
    recovered: t("Recovered", "Восстановлено"), insufficient: t("No baseline yet", "Недостаточно истории"),
  };
  const versionLabels = {
    collector: t("Collector", "Сборщик"), nameEvidence: t("Name evidence", "Проверка имён"),
    applicationCatalog: t("App catalog", "Каталог приложений"), classifier: t("Classifier", "Классификатор"),
    qualityPolicy: t("Quality policy", "Правила оценки"),
  };
  const eventLabels = { ...states, ...failureText, activation: t("Activated", "Активация"), invalid: status.invalid,
    catalog: t("Catalog changed", "Смена каталога") };
  const labels = {
    integrity: t("Integrity", "Целостность"), processing: t("Processing", "Обработка"),
    collector: t("Optional collector", "Дополнительный сборщик"), freshness: t("Freshness", "Свежесть"),
    appTotal: t("Apps of total", "Приложения от всего трафика"), completeness: t("Complete polls", "Полнота опросов"),
    unknown: t("Unnamed", "Без имени"), infrastructure: t("Shared / CDN", "Общие сети и CDN"),
  };
  const confidence = { observed: t("Comparable observations", "Сопоставимые наблюдения"),
    insufficient: t("Limited sample", "Неполная выборка"), unavailable: t("No comparison", "Нет сравнения") };
  const directions = { stable: states.normal, improving: t("Improving", "Рост"), declining: t("Declining", "Снижение"),
    regression: t("Regression", "Регрессия"), unknown: states.insufficient };
  const hourPhases = {
    scheduled: t("Scheduled", "Запланировано"),
    observing: t("Observing", "Идёт замер"),
    pending: t("Awaiting confirmation", "Ожидается сверка"),
    finished: t("Finished · standard collection restored", "Завершён · штатный сбор восстановлен"),
    interrupted: t("Interrupted · standard collection restored", "Прерван · штатный сбор восстановлен"),
  };
  const stamp = (iso: string) => <time dateTime={iso}>{iso.slice(0, 16).replace("T", " ")}</time>;
  const interval = (first?: number | null, last?: number | null) => first && last ?
    <> · {stamp(new Date(first).toISOString())} – {stamp(new Date(last).toISOString())} UTC</> : null;
  return (
    <section className="release-quality" lang={ru ? "ru" : "en"} aria-labelledby="release-quality-heading">
      <header>
        <h2 id="release-quality-heading">{title}</h2>
        <strong data-quality={quality.overall}>{status[quality.overall]}</strong>
        <span data-quality={freshness}>{age[freshness]}{failure && ` · ${failureText[failure]}`}</span>
        <span>{versions.release} · {stamp(model.generatedAt)} UTC</span>
      </header>
      {nativeHour && (
        <p data-native-hour={nativeHour.phase}>
          <b>{t("DNS + TLS trial", "Эксперимент DNS + TLS")} · {nativeHour.revision}</b>
          {" · "}{hourPhases[nativeHour.phase]}{" · "}{t("Verified", "Подтверждено")} {nativeHour.verified}/12
          {" · "}{t("Partial observations", "Частичные наблюдения")} · DNS {nativeHour.dnsPartial} · TLS {nativeHour.tlsPartial}
          <br />{t("Start", "Начало")} {stamp(new Date(nativeHour.first).toISOString())} UTC
          {" · "}{t("Last check", "Последняя проверка")} {stamp(new Date(nativeHour.checkedAt).toISOString())} UTC
        </p>
      )}
      {(freshness === "stale" || freshness === "failed") && (
        <p>{t("Last report only. Current quality is unknown.", "Показан последний отчёт. Текущее качество неизвестно.")}</p>
      )}
      {model.reasons.length > 0 && <p data-quality="warning">{model.reasons.map(reason =>
        reasons.get(reason)?.[ru ? 1 : 0] ?? t("Check data quality", "Проверьте качество данных")).join(" · ")}</p>}
      {model.alerts.map(alert => (
        <p key={alert.field} role="status" data-quality={alert.severity}>
          <strong>{labels[alert.field]} · {alert.severity === "critical" ? t("Critical", "Критично") : t("Warning", "Предупреждение")}</strong>
          {alert.field === "processing" && (alert.severity === "critical" ? t(" · Over 45 seconds", " · Более 45 секунд") :
            t(" · Repeated slowdown", " · Повторное замедление"))}
          {alert.field === "collector" && t(" · Skipped or missing observations", " · Пропущены наблюдения")}
          {interval(alert.firstSeen, alert.lastSeen)}
        </p>
      ))}
      {metrics.map(key => {
        const { state, severity, drop, shifted } = trend[key];
        if (state === "normal" || state === "insufficient") return null;
        return (
          <p key={key} role="status" data-quality={severity ?? state}>
            <strong>{names[key]} · {states[state]}</strong>
            {severity && (severity === "critical" ? t(" · Critical", " · Критично") : t(" · Warning", " · Предупреждение"))}
            {drop != null && drop > 0 && <> · {t("Drop", "Снижение")} {number.format(drop)}{t(" pp", " п. п.")}</>}
            {shifted && t(" · Traffic mix changed", " · Состав трафика изменился")}
            {interval(trend[key].firstSeen, trend[key].lastSeen)}
          </p>
        );
      })}
      {freshness === "fresh" && volume && (
        <section className="quality-mix" data-observed-volume="" aria-label={t("Observed flows", "Наблюдаемые потоки")}>
          <div className="mix-heading">
            <h3>{t("Observed flows", "Наблюдаемые потоки")}</h3>
            <b>{bytes(volume.totalBytes)}</b>
            <span>{t("24h", "24 ч")} · {volume.polls}/288 {t("polls", "опросов")} · {stamp(volume.last)} UTC</span>
          </div>
          <dl>
            <div><dt>{t("With detail", "С детализацией")}</dt>
              <dd>{bytes(volume.retainedBytes)} <span>· {percent(volume.detailPct)}</span></dd></div>
            <div><dt>{t("Without detail", "Без детализации")}</dt><dd>{bytes(volume.droppedBytes)}</dd></div>
            <div><dt>{t("Confirmed domains", "Подтверждённые домены")}</dt>
              <dd>{bytes(volume.namedBytes)} <span>· {percent(volume.domainPct)}</span></dd></div>
            <div><dt>{t("Apps of named traffic", "Приложения среди доменов")}</dt>
              <dd>{bytes(volume.appBytes)} <span>· {percent(volume.appPct)}</span></dd></div>
          </dl>
          <p>{t("Gaps are excluded. Domain coverage includes bytes without detail in its denominator.",
            "Пропуски исключены. Доля доменов считается от всего наблюдаемого объёма, включая байты без детализации.")}
            {volume.clipped > 0 && <> {t("Polls excluded from release checks", "Опросов вне оценки релиза из-за лимита")} · {volume.clipped}.</>}</p>
        </section>
      )}
      {freshness === "fresh" && <NamedTrafficMix period={model.periods[0]} ru={ru} />}
      <details>
        <summary>{t("Coverage and history", "Покрытие и история")} · {model.reasons.includes("poll_limit")
          ? t("Retained rows only", "Только сохранённые строки") : t("Latest polls", "Последние опросы")} ({model.polls}) · {names.domains} {percent(current.domains)} · {names.applications} {percent(current.applications)}</summary>
        <p>{t("Network-wide, independent of filters. Domains use sampled bytes. Apps use bytes with a verified name.",
          "Вся сеть, независимо от фильтров. Домены считаются от объёма выборки, приложения — от байтов с подтверждённым именем.")}</p>
        <div className="quality-checks">
          <div>
            <b>{t("Integrity", "Целостность")} · <span data-quality={quality.integrity}>{status[quality.integrity]}</span></b>
            <p>{t("Polls", "Опросов")} · {model.polls}/9 · {percent(model.activity?.completeness)}</p>
            <p>{labels.processing} · {duration(model.activity?.processingMs)}</p>
          </div>
          {metrics.map(key => (
            <div key={key}>
              <b>{names[key]} · <span data-quality={quality[key]}>{status[quality[key]]}</span></b>
              <p>{percent(current[key])} · {t("Minimum", "Минимум")} {key === "domains" ? "45%" : "80%"}</p>
              <p>{trend[key].direction ? directions[trend[key].direction] : states[trend[key].state]} · {t("Baseline", "База")} {percent(trend[key].baseline)}</p>
            </div>
          ))}
          <div>
            <b>{labels.appTotal} · <span data-quality={model.appTotalStatus}>{status[model.appTotalStatus]}</span></b>
            <p>{percent(current.appTotal)} · {t("Minimum", "Минимум")} 36%</p>
            <p>{t("Typed", "С известным типом")} {percent(current.typedShare)} · UDP {percent(current.udpShare)}</p>
          </div>
        </div>
        <p><b>{scope} · {percent(current.applicationScopePct)}</b> · {t(
          "App matches among named bytes left after these exclusions. The release check still uses all named bytes.",
          "Доля приложений среди оставшихся именованных байтов. В проверку релиза по-прежнему входят все именованные байты.")}</p>
        <p>{labels.collector} · {percent(model.activity?.collectorShare)} · {t("Completed observations in its own window.",
          "Доля завершённых наблюдений в собственном окне.")}</p>
        <h3>{t("Release comparison", "Сравнение релизов")}</h3>
        {comparison ? (
          <>
            <b>{comparison.before} → {comparison.after}</b>
            <p>{names.domains} {pp(comparison.domains)} · {names.applications} {pp(comparison.applications)}</p>
            <p>{t("Observed differences alone cannot establish the cause.", "Разница в наблюдениях сама по себе не доказывает причину.")}</p>
          </>
        ) : <p>{t("No comparable releases yet.", "Пока нет сопоставимых релизов.")}</p>}
        <details>
          <summary>{t("Release history", "История релизов")}</summary>
          <p>{t("Observed traffic by revision. Verify rollback candidates independently.",
            "Наблюдения по версиям. Отдельно проверьте кандидата для отката.")}</p>
          {model.events.filter(e => e.kind === "activation").reverse().map(e => (
            <div key={e.time}>
              <b>{e.release} · {e.activatedAt ? eventLabels.activation : t("First observed", "Первое наблюдение")} {stamp(new Date(e.activatedAt ?? e.time).toISOString())} UTC</b>
              <p>{t("Last check", "Последняя проверка")} · {status[e.status ?? "unavailable"]} · {confidence[e.confidence ?? "unavailable"]}</p>
              {Boolean(e.changed?.length) && <p>{e.changed?.map(k => versionLabels[k]).join(", ")}</p>}
              {e.rollback && <p>{t("Rollback candidate ", "Кандидат для отката ")}{e.rollback}</p>}
              {[e.rollback, e.release].map(revision => {
                const row = model.releases.find(item => item.release === revision);
                return row && <p key={revision}>{revision} · {row.polls} {t("polls", "опросов")}
                  {row.flowBytes != null && ` · ${number.format(row.flowBytes)} B`} · H/F {percent(row.domains)} · A/H {percent(row.applications)} · A/F {percent(row.appTotal)}</p>;
              })}
            </div>
          ))}
        </details>
        <h3>{t("Coverage history", "История покрытия")}</h3>
        <p>{t("Unnamed bytes have no verified name. Shared networks serve many apps. Both shares use sampled bytes.",
          "У безымянного трафика нет подтверждённого имени. Общие сети обслуживают разные приложения. Обе доли считаются от выборки.")}</p>
        <div className="quality-legend">
          <span data-metric="domains">{names.domains}</span>
          <span data-metric="applications">{names.applications}</span>
          <span>{t("Polls", "Опросов")}</span>
        </div>
        {model.periods.map(period => {
          const label = period.days === 1 ? t("24h", "24 ч") : period.days + t("d", " дн.");
          const { points, activity } = period;
          const limit = Math.max(45_000, ...activity.map(row => row.processingMs ?? 0));
          return (
            <details className="quality-period" key={period.days}>
              <summary>
                <b>{label}</b>
                {metrics.map(key => <span key={key} data-metric={key} aria-label={names[key]}>{percent(period[key])}</span>)}
                <span aria-label={t("Polls", "Опросов")}>{period.polls}</span>
              </summary>
              {period.days === 1 && period.namedTraffic && (freshness === "delayed" || freshness === "stale") && (
                <p>{t("Last report", "Последний отчёт")} · {stamp(model.generatedAt)} UTC</p>
              )}
              {(period.days !== 1 || freshness === "delayed" || freshness === "stale") &&
                <NamedTrafficMix period={period} ru={ru} />}
              {points.length ? (
                <>
                  <p>{labels.completeness} · {percent(period.completeness)} ({period.polls}/{period.expected ?? "—"})</p>
                  <p>{scope} · {percent(period.applicationScopePct)}</p>
                  <p><span style={{ color: colors.appTotal }}>{labels.appTotal} {percent(period.appTotal)}</span> · 0–100%</p>
                  <Plot period={period} events={model.events} keys={["domains", "applications", "appTotal"]}
                    label={`${label} · ${names.domains} / ${names.applications} / ${labels.appTotal} · 0–100%`} />
                  <p>{t("Dashes mark releases (blue), catalogs (amber), issues (red) and recovery (green). Lines break at gaps.",
                    "Штрихи отмечают релизы (синий), каталоги (жёлтый), проблемы (красный) и восстановление (зелёный). Разрывы показывают пропуски.")}</p>
                  <p><span style={{ color: colors.unknownShare }}>{labels.unknown}</span> · <span style={{ color: colors.infrastructureShare }}>{labels.infrastructure}</span></p>
                  <Plot period={period} keys={["unknownShare", "infrastructureShare"]} label={`${label} · ${labels.unknown} / ${labels.infrastructure} · 0–100%`} />
                  <div className="quality-axis">{stamp(points[0].at)}<span>UTC · 0–100%</span>{stamp(points[points.length - 1].at)}</div>
                </>
              ) : <p>{t("No observations in this period.", "Нет наблюдений за этот период.")}</p>}
              {activity.length > 0 && <>
                <p><span style={{ color: colors.completeness }}>{labels.completeness}</span> · <span style={{ color: colors.collectorShare }}>{labels.collector}</span> · 0–100%</p>
                <p>{period.days === 1 ? t("Each update covers nine polls.", "Каждое обновление охватывает девять опросов.") :
                  t("Daily completeness, lowest collector completion and longest processing time.",
                    "Полнота за сутки, минимум завершённых наблюдений сборщика и максимальное время обработки.")}</p>
                <Plot period={period} activity keys={["completeness", "collectorShare"]} label={`${label} · ${labels.completeness} / ${labels.collector}`} />
                <p>{labels.processing} · 0–{duration(limit)}</p>
                <Plot period={period} activity keys={["processingMs"]} limit={limit} label={`${label} · ${labels.processing} · 0–${duration(limit)}`} />
                <div className="quality-axis">{stamp(activity[0].at)}<span>UTC</span>{stamp(activity[activity.length - 1].at)}</div>
              </>}
            </details>
          );
        })}
        <details>
          <summary>{t("Recent events", "Последние события")}</summary>
          {model.events.length === 0 && <p>{t("No events recorded.", "Событий пока нет.")}</p>}
          {model.events.slice(-12).reverse().map((event, index) => (
            <p key={index}>
              {stamp(new Date(event.time).toISOString())} UTC · {eventLabels[event.kind]}
              {event.field && ` · ${names[event.field]}`}{event.release && ` · ${event.release}`}
            </p>
          ))}
        </details>
        <details>
          <summary>{t("Component versions", "Версии компонентов")}</summary>
          <dl>{(Object.keys(versionLabels) as Array<keyof typeof versionLabels>).map(key => (
            <div key={key}><dt>{versionLabels[key]}</dt><dd>{versions[key]}</dd></div>
          ))}</dl>
        </details>
      </details>
    </section>
  );
}
