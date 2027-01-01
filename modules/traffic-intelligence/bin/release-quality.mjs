#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readReleaseQuality } from "../lib/accounting/release-view.mjs";
import { compareReleases, comparisonConfidence } from "../lib/release-quality/comparison.mjs";

function format(model, cmd, language, selection) {
  const t = (en, ru) => language === "ru" ? ru : en;
  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 2 });
  const pct = n => n == null ? "—" : number.format(n) + "%";
  const pp = n => n == null ? "—" : number.format(n) + t(" pp", " п. п.");
  const scope = row => t("Excluding background and shared infrastructure", "Без фона и общей инфраструктуры")
    + " · " + pct(row.applicationScopePct) + t(" (informational)", " (справочно)");
  const status = code => language === "ru" ? ({
    pass: "норма", below_minimum: "ниже минимума", insufficient: "мало данных", unavailable: "недоступно",
    invalid: "ошибка данных", delayed: "задержка", fresh: "актуально", stale: "устарело", failed: "сбой",
    normal: "стабильно", provisional: "возможное падение", confirmed: "падение подтверждено",
    improving: "рост", stable: "стабильно", declining: "снижение", regression: "регрессия", unknown: "нет оценки",
    processing: "обработка", collector: "сборщик", integrity: "целостность", freshness: "свежесть",
    activation: "активация", catalog: "смена каталога",
    recovering: "восстанавливается", recovered: "восстановлено", warning: "предупреждение", critical: "критично",
  })[code] ?? code : code;
  const lines = [t("Release Quality", "Качество релиза") + " · " + model.versions.release + " · " +
    model.generatedAt + " · " + status(model.freshness)];
  if (model.failure) lines.push(t("Update failed", "Ошибка обновления") + " · " + model.failure);
  const names = { domains: t("Domains H/F", "Домены H/F"), applications: t("Applications A/H", "Приложения A/H") };
  if (cmd === "history") {
    lines.push(selection.days + t(" days", " дней") + " · " + selection.polls + t(" polls", " опросов"),
      "H/F " + pct(selection.domains) + " · A/H " + pct(selection.applications) + " · A/F " + pct(selection.appTotal),
      scope(selection),
      t("Completeness", "Полнота") + " · " + pct(selection.completeness));
    for (const p of selection.points) lines.push([p.at, p.release, pct(p.domains), pct(p.applications)].join("  "));
  } else if (cmd === "compare") {
    lines.push(selection.before + " → " + selection.after,
      selection.confidence === "observed" ? t("Comparable observations", "Сопоставимые наблюдения") :
        t("Limited sample", "Неполная выборка"),
      "H/F " + pp(selection.domains) + " · A/H " + pp(selection.applications),
      ...selection.samples.map(row => [row.release, row.polls + t(" polls", " опросов"), pct(row.domains),
        pct(row.applications), pct(row.appTotal)].join(" · ")),
      t("Different samples. Check the traffic mix.", "Разные выборки. Учитывайте состав трафика."));
  } else {
    if (cmd === "status") {
      const volume = model.volume;
      if (volume) lines.push(
        t("Observed flows over 24h", "Наблюдаемые потоки за 24 ч") + " · " + volume.polls + "/288 · " +
          volume.totalBytes + " B · " + t("without detail", "без детализации") + " " + volume.droppedBytes + " B · " +
          t("clipped polls", "неполных опросов") + " " + volume.clipped + " · " + volume.last,
        t("Confirmed domains of observed bytes", "Подтверждённые домены от наблюдаемых байтов") + " " +
          pct(volume.domainPct) + " · A/H " + pct(volume.appPct));
      if (model.reasons.includes("poll_limit")) lines.push(t("Current rates use retained rows only", "Текущие доли рассчитаны по сохранённым строкам"));
      const hour = model.nativeHour;
      if (hour) {
        const phase = { scheduled: "ожидается запуск", observing: "идёт замер", pending: "ожидается сверка",
          finished: "завершён, штатный сбор восстановлен", interrupted: "прерван, штатный сбор восстановлен" };
        lines.push("DNS + TLS · " + hour.revision + " · " + t(hour.phase, phase[hour.phase]) +
          " · " + hour.verified + "/12 · " + t("partial", "частичные") +
          " DNS " + hour.dnsPartial + " · TLS " + hour.tlsPartial + " · " + new Date(hour.checkedAt).toISOString());
      }
      lines.push(t("Overall", "Итог") + " · " + status(model.quality.overall),
        t("Integrity", "Целостность") + " · " + status(model.quality.integrity) + " · " + model.polls + "/9",
        "A/F " + pct(model.current.appTotal) + " · " + status(model.appTotalStatus) + " · UDP " + pct(model.current.udpShare),
        scope(model.current),
        t("Type coverage", "Доля трафика с типом") + " · " + pct(model.current.typedShare),
        t("Collector", "Сборщик") + " · " + pct(model.activity?.collectorShare),
        t("Processing", "Обработка") + " · " + (model.activity?.processingMs == null ? "—" : model.activity.processingMs + t(" ms", " мс")));
      if (model.reasons.length) lines.push(model.reasons.join(" · "));
      lines.push(Object.entries(model.versions).map(([k, v]) => k + "=" + v).join(" "));
    }
    for (const [k, label] of Object.entries(names)) {
      const row = model.trend[k];
      lines.push([label, pct(model.current[k]), status(model.quality[k]), status(row.state), status(row.severity),
        row.baseline == null ? null : t("median ", "медиана ") + pct(row.baseline),
        row.drop == null ? null : t("drop ", "снижение ") + pp(row.drop),
        status(row.direction), row.firstSeen && new Date(row.firstSeen).toISOString(),
        row.lastSeen && new Date(row.lastSeen).toISOString(),
        row.shifted ? t("traffic mix changed", "изменился состав трафика") : null].filter(Boolean).join(" · "));
    }
    for (const alert of model.alerts) {
      lines.push([status(alert.field), status(alert.severity), new Date(alert.firstSeen).toISOString(),
        new Date(alert.lastSeen).toISOString()].join(" · "));
    }
    if (cmd === "regressions") for (const e of selection.events) {
      lines.push([new Date(e.time).toISOString(), e.field || e.release, status(e.kind)].filter(Boolean).join("  "));
    }
  }
  return lines.join("\n");
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    dir: { type: "string", default: "/out" }, lang: { type: "string", default: "en" },
    json: { type: "boolean" }, days: { type: "string" }, before: { type: "string" }, after: { type: "string" },
  } });
  const [cmd] = positionals;
  if (positionals.length !== 1 || !["status", "history", "compare", "regressions"].includes(cmd) ||
      !["en", "ru"].includes(values.lang) || (cmd !== "history" && values.days !== undefined) ||
      (cmd !== "compare" && (values.before !== undefined || values.after !== undefined))) throw new Error();
  const data = readReleaseQuality(values.dir);
  if (!data) throw new Error();
  const selection = cmd === "history" ? data.periods.find(p => String(p.days) === (values.days ?? "7")) :
    cmd === "compare" ? compareReleases(data.releases, values.before, values.after) :
    cmd === "regressions" ? { trend: data.trend, alerts: data.alerts, events: data.events } : data;
  if (!selection) throw new Error();
  if (cmd === "compare") {
    selection.confidence = comparisonConfidence(data.releases, selection.before, selection.after);
    selection.samples = [selection.before, selection.after].map(revision => data.releases.find(row => row.release === revision));
  }
  console.log(values.json ? JSON.stringify({ ...selection, qualitySchemaVersion: 1, generatedAt: data.generatedAt,
    freshness: data.freshness, failure: data.failure }) : format(data, cmd, values.lang, selection));
  if (data.freshness !== "fresh" || (cmd === "status" && data.quality.overall !== "pass") ||
      (cmd === "regressions" && (data.alerts.length || Object.values(data.trend).some(t => t.severity)))) process.exitCode = 1;
} catch {
  console.error("Release quality unavailable / Качество релиза недоступно");
  console.error("release-quality.mjs status | history [--days 1|7|14|30|90] | regressions | compare --before REV --after REV  [--dir PATH] [--json] [--lang ru|en]");
  process.exitCode = 2;
}
