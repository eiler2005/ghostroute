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
function Plot({ period, label }: { period: Period; label: string }) {
  const { points } = period;
  const start = Date.parse(points[0].at);
  const span = Date.parse(points[points.length - 1].at) - start;
  const maxGap = period.days === 1 ? 5.5 * 60_000 : 1.5 * 86_400_000;
  return (
    <svg viewBox="-4 -4 608 108" width="100%" height="100" preserveAspectRatio="none" role="img" aria-label={label}>
      <path d="M0 0H600 M0 50H600 M0 100H600" fill="none" stroke="var(--line, #30353b)" />
      {metrics.map(key => {
        const path = points.map((point, index) => {
          if (point[key] == null) return "";
          const x = span ? 600 * (Date.parse(point.at) - start) / span : 300;
          const previous = points[index - 1];
          const join = previous?.[key] != null && previous.release === point.release
            && Date.parse(point.at) - Date.parse(previous.at) <= maxGap;
          return `${join ? "L" : "M"}${x.toFixed(1)} ${(100 - point[key]).toFixed(1)}${join ? "" : "h0"}`;
        }).join("");
        return <path key={key} data-metric={key} d={path} fill="none" stroke="currentColor"
          strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />;
      })}
    </svg>
  );
}

export function ReleaseQualityCard({ report: model, ru }: { report: ReleaseQualityModel | null; ru: boolean }) {
  const t = (en: string, russian: string) => ru ? russian : en;
  const number = new Intl.NumberFormat(ru ? "ru" : "en", { maximumFractionDigits: 2 });
  const percent = (n: number | null) => n == null ? "—" : number.format(n) + "%";
  const pp = (n: number | null) => n == null ? "—" : (n > 0 ? "+" : "") + number.format(n) + t(" pp", " п. п.");
  const title = t("Release Quality", "Качество релиза");
  if (!model) return (
    <section className="release-quality" lang={ru ? "ru" : "en"} aria-label={title}>
      <h2>{title}</h2>
      <p>{t("Release report unavailable. Waiting for verified observations.", "Отчёт недоступен. Ожидаются проверенные наблюдения.")}</p>
    </section>
  );
  const { quality, current, freshness, failure, versions, trend, comparison } = model;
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
  const eventLabels = { ...states, ...failureText, activation: t("Activated", "Активация"), invalid: status.invalid };
  const stamp = (iso: string) => <time dateTime={iso}>{iso.slice(0, 16).replace("T", " ")}</time>;
  return (
    <section className="release-quality" lang={ru ? "ru" : "en"} aria-labelledby="release-quality-heading">
      <header>
        <h2 id="release-quality-heading">{title}</h2>
        <strong data-quality={quality.overall}>{status[quality.overall]}</strong>
        <span data-quality={freshness}>{age[freshness]}{failure && ` · ${failureText[failure]}`}</span>
        <span>{versions.release} · {stamp(model.generatedAt)} UTC</span>
      </header>
      {(freshness === "stale" || freshness === "failed") && (
        <p>{t("Last report only. Current quality is unknown.", "Показан последний отчёт. Текущее качество неизвестно.")}</p>
      )}
      {model.reasons.length > 0 && <p data-quality="warning">{model.reasons.map(reason =>
        reasons.get(reason)?.[ru ? 1 : 0] ?? t("Check data quality", "Проверьте качество данных")).join(" · ")}</p>}
      {metrics.map(key => {
        const { state, severity, drop, shifted } = trend[key];
        if (state === "normal" || state === "insufficient") return null;
        return (
          <p key={key} role="status" data-quality={severity ?? state}>
            <strong>{names[key]} · {states[state]}</strong>
            {severity && (severity === "critical" ? t(" · Critical", " · Критично") : t(" · Warning", " · Предупреждение"))}
            {drop != null && drop > 0 && <> · {t("Drop", "Снижение")} {number.format(drop)}{t(" pp", " п. п.")}</>}
            {shifted && t(" · Traffic mix changed", " · Состав трафика изменился")}
          </p>
        );
      })}
      <details>
        <summary>{t("Coverage and history", "Покрытие и история")} · {names.domains} {percent(current.domains)} · {names.applications} {percent(current.applications)}</summary>
        <p>{t("Network-wide, independent of filters. Domains use sampled bytes. Apps use bytes with a verified name.",
          "Вся сеть, независимо от фильтров. Домены считаются от объёма выборки, приложения — от байтов с подтверждённым именем.")}</p>
        <div className="quality-checks">
          <div>
            <b>{t("Integrity", "Целостность")} · <span data-quality={quality.integrity}>{status[quality.integrity]}</span></b>
            <p>{t("Polls", "Опросов")} · {model.polls}</p>
            <p>{t("Apps of total", "Приложения от всего трафика")} {percent(current.appTotal)} · UDP {percent(current.udpShare)}</p>
          </div>
          {metrics.map(key => (
            <div key={key}>
              <b>{names[key]} · <span data-quality={quality[key]}>{status[quality[key]]}</span></b>
              <p>{percent(current[key])} · {t("Minimum", "Минимум")} {key === "domains" ? "45%" : "80%"}</p>
              <p>{states[trend[key].state]} · {t("Baseline", "База")} {percent(trend[key].baseline)}</p>
            </div>
          ))}
        </div>
        <h3>{t("Release comparison", "Сравнение релизов")}</h3>
        {comparison ? (
          <>
            <b>{comparison.before} → {comparison.after}</b>
            <p>{names.domains} {pp(comparison.domains)} · {names.applications} {pp(comparison.applications)}</p>
            <p>{t("Observed differences alone cannot establish the cause.", "Разница в наблюдениях сама по себе не доказывает причину.")}</p>
          </>
        ) : <p>{t("No comparable releases yet.", "Пока нет сопоставимых релизов.")}</p>}
        <h3>{t("Coverage history", "История покрытия")}</h3>
        <div className="quality-legend">
          <span data-metric="domains">{names.domains}</span>
          <span data-metric="applications">{names.applications}</span>
          <span>{t("Polls", "Опросов")}</span>
        </div>
        {model.periods.map(period => {
          const label = period.days === 1 ? t("24h", "24 ч") : period.days + t("d", " дн.");
          const { points } = period;
          return (
            <details className="quality-period" key={period.days}>
              <summary>
                <b>{label}</b>
                {metrics.map(key => <span key={key} data-metric={key} aria-label={names[key]}>{percent(period[key])}</span>)}
                <span aria-label={t("Polls", "Опросов")}>{period.polls}</span>
              </summary>
              {points.length ? (
                <>
                  <Plot period={period} label={`${label} · ${names.domains} / ${names.applications} · 0–100%`} />
                  <div className="quality-axis">{stamp(points[0].at)}<span>UTC · 0–100%</span>{stamp(points[points.length - 1].at)}</div>
                </>
              ) : <p>{t("No observations in this period.", "Нет наблюдений за этот период.")}</p>}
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
