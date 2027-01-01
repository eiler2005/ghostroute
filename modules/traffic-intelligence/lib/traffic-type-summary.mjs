const TYPES = new Map([
  ["p2p_transfer", ["P2P / Torrents", "P2P / Торренты"]],
  ["peer_candidate", ["Possible peer transfer", "Возможная передача между пирами"]],
  ["bulk_download", ["Possible bulk download", "Возможная крупная загрузка"]],
  ["vpn_possible", ["Possible VPN", "Возможный VPN"]],
  ["video_conferencing", ["Conferencing services", "Сервисы видеоконференций"]],
  ["software_download", ["Software delivery", "Доставка обновлений"]],
  ["ai_assistant", ["AI assistants", "ИИ-ассистенты"]],
  ["apple_ecosystem", ["Apple services", "Сервисы Apple"]],
  ["collaboration", ["Collaboration", "Совместная работа"]],
  ["developer_platform", ["Developer platforms", "Платформы разработки"]],
  ["developer_saas", ["Developer services", "Сервисы для разработки"]],
  ["education", ["Education", "Образование"]],
  ["finance", ["Finance", "Финансы"]],
  ["game", ["Games", "Игры"]],
  ["google_services", ["Google services", "Сервисы Google"]],
  ["media_streaming", ["Media streaming", "Потоковые медиа"]],
  ["messenger", ["Messaging", "Мессенджеры"]],
  ["microsoft_services", ["Microsoft services", "Сервисы Microsoft"]],
  ["network_diagnostics", ["Network diagnostics", "Диагностика сети"]],
  ["news_media", ["News and media", "Новости и медиа"]],
  ["personal_cloud", ["Personal cloud", "Личные облака"]],
  ["productivity", ["Productivity", "Рабочие приложения"]],
  ["productivity_mail", ["Email", "Почта"]],
  ["provider_cdn", ["Content delivery networks", "Сети доставки контента"]],
  ["search_platform", ["Search platforms", "Поисковые платформы"]],
  ["service_background", ["Background services", "Фоновые сервисы"]],
  ["service_system", ["System services", "Системные сервисы"]],
  ["shopping_consumer", ["Shopping", "Покупки"]],
  ["short_video_social", ["Short videos", "Короткие видео"]],
  ["social_media", ["Social media", "Социальные сети"]],
  ["social_messenger", ["Social media and messaging", "Социальные сети и мессенджеры"]],
  ["social_professional", ["Professional networks", "Профессиональные сети"]],
  ["travel_maps", ["Travel and maps", "Путешествия и карты"]],
  ["video_streaming", ["Video streaming", "Потоковое видео"]],
  ["possible_p2p_video", ["Possible P2P video", "Возможное P2P-видео"]],
  ["unknown", ["Unknown type", "Неизвестный тип"]],
]);

const CONFIDENCE = [
  ["high", ["high", "высокая"]], ["medium", ["medium", "средняя"]],
  ["low", ["low", "низкая"]], ["unknown", ["unknown", "неизвестна"]],
];
const STATUS = new Map([
  ["unavailable", ["evidence unavailable", "нет данных подтверждения"]],
  ["pass", ["requirements met", "требования выполнены"]],
  ["below_minimum", ["below minimum", "ниже минимума"]],
  ["insufficient", ["insufficient observations", "недостаточно наблюдений"]],
]);
const REASONS = new Map([
  ["missing_receipts", ["missing sampler receipts", "нет подтверждений опросов"]],
  ["unknown_revision", ["unknown reader version", "неизвестная версия сборщика"]],
  ["receipt_mismatch", ["inconsistent sampler receipts", "расхождение подтверждений опросов"]],
  ["duplicate_poll", ["duplicate poll", "повтор опроса"]],
  ["invalid_totals", ["inconsistent totals", "суммы расходятся"]],
  ["poll_gap", ["missing polls or irregular spacing", "пропущены опросы или нарушен интервал"]],
  ["stale_or_future", ["sample times outside the allowed window", "время наблюдений вне допустимого окна"]],
  ["poll_limit", ["sample limit reached", "достигнут лимит строк в опросе"]],
  ["low_volume", ["insufficient measured volume", "недостаточный объём измерений"]],
]);
const bytes = value => Number.isSafeInteger(value) && value >= 0;
const utc = value => {
  const timestamp = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
};

export function formatTrafficTypeSummary(result, language, { check = false } = {}) {
  const russian = language === "ru";
  const label = ([en, ru]) => russian ? ru : en;
  const locale = russian ? "ru-RU" : "en-US";
  const integer = new Intl.NumberFormat(locale);
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const unit = label(["bytes", "байт"]);
  const unavailable = label(["unavailable", "недоступно"]);
  const ratio = (value, total) => bytes(value) && bytes(total) && total > 0
    ? percent.format(value / total) : unavailable;
  const volume = value => {
    if (value >= 1024 ** 3) return `${decimal.format(value / 1024 ** 3)} GiB`;
    if (value >= 1024 ** 2) return `${decimal.format(value / 1024 ** 2)} MiB`;
    return `${integer.format(value)} ${unit}`;
  };
  const amount = (value, total) => bytes(value) ? `${volume(value)} (${ratio(value, total)})` : unavailable;
  const status = label(STATUS.get(result.status) ?? ["invalid evidence", "некорректные данные"]);
  const lines = [check ? `${label(["Release check", "Проверка допуска"])} — ${status}`
    : label(["Traffic coverage — diagnostic only", "Покрытие трафика — только диагностика"])];
  const coverage = result.coverage ?? (check ? undefined : result);
  if (!coverage) return [...lines, label(["Coverage measurements unavailable", "Измерения покрытия недоступны"])].join("\n");

  const first = utc(coverage.firstSampleUtc);
  const last = utc(coverage.lastSampleUtc);
  if (first && last) lines.push(`${label(["Sample window (UTC)", "Окно наблюдений (UTC)"])} — ${first} – ${last}`);
  if (bytes(result.polls)) lines.push(`${label(["Polls", "Опросы"])} — ${result.polls}${check ? " / 9" : ""}`);
  const reasons = Array.isArray(result.reasons) ? result.reasons.flatMap(reason =>
    REASONS.has(reason) ? [label(REASONS.get(reason))] : []) : [];
  if (reasons.length) lines.push(`${label(["Reasons", "Причины"])} — ${reasons.join(" · ")}`);

  const total = coverage.flowBytes;
  const named = coverage.destinations?.identifiedBytes;
  const catalog = coverage.applications?.identifiedCatalogBytes;
  const fraction = (value, base) => bytes(value) && bytes(base)
    ? `${ratio(value, base)} (${integer.format(value)} / ${integer.format(base)} ${unit})` : unavailable;
  const criterion = (minimum, passed) => check && Number.isFinite(minimum) && minimum >= 0 && minimum <= 100 && typeof passed === "boolean"
    ? ` · ${label(["minimum", "минимум"])} ${percent.format(minimum / 100)} — ${passed
      ? label(["met", "выполнен"]) : label(["not met", "не выполнен"])}` : "";
  lines.push(
    `${label(["Measured flow volume (F)", "Объём измеренных потоков (F)"])} — ${bytes(total) ? volume(total) : unavailable}`,
    `${label(["Verified destination names (H/F)", "Подтверждённые имена (H/F)"])} — ${fraction(named, total)}${criterion(result.minimumPct, result.destinationsPass)}`,
    `${label(["Catalog applications among verified names (A/H)", "Приложения из каталога среди подтверждённых имён (A/H)"])} — ${fraction(catalog, named)}${criterion(result.appsMinimumPct, result.appsPass)}`,
  );
  lines.push(`${label(["Catalog applications across all flows (A/F)", "Приложения из каталога среди всех потоков (A/F)"])} — ${fraction(catalog, total)}`);
  const gaps = result.intelligence?.catalogGaps;
  if (!check && gaps && [named, catalog, gaps.backgroundBytes, gaps.providerBytes, gaps.gapBytes].every(bytes) &&
      catalog + gaps.backgroundBytes + gaps.providerBytes + gaps.gapBytes === named) {
    lines.push(label(["Named bytes without an application (share of H)", "Имена без приложения (доля от H)"]),
      `  ${label(["Background and system", "Фоновые и системные"])} — ${amount(gaps.backgroundBytes, named)}`,
      `  ${label(["Shared infrastructure", "Общая инфраструктура"])} — ${amount(gaps.providerBytes, named)}`,
      `  ${label(["Catalog review candidates", "Кандидаты на проверку каталога"])} — ${amount(gaps.gapBytes, named)}`);
  }
  const types = coverage.trafficTypes;
  if (!types) return [...lines, label(["Traffic types unavailable", "Типы трафика недоступны"])].join("\n");

  const breakdown = matrix => CONFIDENCE.filter(([key]) => bytes(matrix?.[key]) && matrix[key] > 0)
    .map(([key, name]) => `${label(name)} ${amount(matrix[key], total)}`).join(" · ");
  lines.push("", label(["Traffic types (share of F)", "Типы трафика (доля от F)"]),
    `${label(["Classified (high + medium)", "Тип определён (высокая + средняя)"])} — ${amount(types.typedBytes, total)}`,
    `${label(["Hypotheses (low confidence)", "Гипотезы (низкая уверенность)"])} — ${amount(types.tentativeBytes, total)}`,
    `${label(["Unclassified remainder", "Остаток без типа"])} — ${amount(types.unknownBytes, total)}`);
  const confidence = breakdown(types.byConfidence);
  if (confidence) lines.push(`${label(["Overall confidence", "Уверенность по всему объёму"])} — ${confidence}`);

  const rows = new Map();
  for (const [type, counts] of Object.entries(types.byType ?? {})) {
    const name = label(TYPES.get(type) ?? ["Other types", "Прочие типы"]);
    const row = rows.get(name) ?? { total: 0 };
    for (const [key] of CONFIDENCE) {
      if (!bytes(counts?.[key])) continue;
      row[key] = (row[key] ?? 0) + counts[key];
      row.total += counts[key];
    }
    if (row.total > 0) rows.set(name, row);
  }
  const largest = [...rows].sort(([a, x], [b, y]) => y.total - x.total || a.localeCompare(b, locale)).slice(0, 6);
  if (largest.length) lines.push("", label(["Largest types by volume", "Крупнейшие типы по объёму"]));
  for (const [name, row] of largest) lines.push(`  ${name} — ${amount(row.total, total)} · ${breakdown(row)}`);
  const media = result.intelligence?.udpServices;
  if (media && !check) {
    const zoom = media.byService?.zoom?.bytes, teams = media.byService?.teams?.bytes;
    const valid = media.diagnosticOnly === true && media.available === true && media.status === "ok" &&
      media.confidence === "medium" && bytes(zoom) && bytes(teams) && bytes(media.all?.bytes) &&
      zoom + teams === media.all.bytes && bytes(total) && bytes(named) && media.all.bytes <= total - named;
    lines.push("", label(["Possible UDP services (medium confidence, excluded from name coverage)",
      "Вероятные UDP-сервисы (средняя уверенность, вне покрытия имён)"]));
    if (valid) lines.push(`  Zoom — ${volume(zoom)} · Teams — ${volume(teams)}`);
    else lines.push(`  ${unavailable}`);
  }
  return lines.join("\n");
}
