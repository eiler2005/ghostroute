import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

const MAX_FILE_BYTES = 64 * 1024;
const RECENT_MEASUREMENT_MS = 10 * 60_000;
const MAX_AGE_MS = 45 * 60_000;
const MAX_CLOCK_SKEW_MS = 30_000;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const FAILURES = new Map([
  ["snapshot", "The latest snapshot could not be processed."],
  ["timeout", "Snapshot processing timed out."],
  ["worker", "The snapshot processor stopped unexpectedly."],
  ["io", "The snapshot source is unavailable."],
]);
const QUALITY = new Map([
  ["poll_gap", "Some polls are missing or irregular."],
  ["stale_or_future", "Sample times were outside the expected window."],
  ["poll_limit", "A poll reached its sample limit."],
  ["low_volume", "Measured volume was low."],
]);
const LABELS = new Map([
  ["ai_assistant", "AI assistants"], ["apple_ecosystem", "Apple services"], ["collaboration", "Collaboration"],
  ["developer_platform", "Developer platforms"], ["developer_saas", "Developer services"], ["education", "Education"],
  ["finance", "Finance"], ["game", "Games"], ["google_services", "Google services"],
  ["media_streaming", "Media streaming"], ["messenger", "Messaging"], ["microsoft_services", "Microsoft services"],
  ["network_diagnostics", "Network diagnostics"], ["news_media", "News and media"], ["personal_cloud", "Personal cloud"],
  ["productivity", "Productivity"], ["productivity_mail", "Email"], ["provider_cdn", "Content delivery networks"],
  ["search_platform", "Search platforms"], ["service_background", "Background services"],
  ["service_system", "System services"], ["shopping_consumer", "Shopping"], ["short_video_social", "Short videos"],
  ["social_media", "Social media"], ["social_messenger", "Social media and messaging"],
  ["social_professional", "Professional networks"], ["travel_maps", "Travel and maps"],
  ["video_streaming", "Video streaming"], ["possible_p2p_video", "Possible P2P video"], ["unknown", "Unknown type"],
]);
const LEVELS = ["high", "medium", "low", "unknown"];
const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const emptyCounts = () => ({ high: 0, medium: 0, low: 0, unknown: 0 });

function utc(value) {
  if (typeof value !== "string" || !UTC.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const normalized = date.toISOString();
  return normalized === (value.length === 20 ? value.slice(0, -1) + ".000Z" : value) ? normalized : null;
}

function readSmallJson(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new Error();
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (!read) break;
      length += read;
    }
    if (length !== stat.size) throw new Error();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
  } finally {
    closeSync(fd);
  }
}

function checkedReport(raw, now) {
  if (raw?.diagnosticOnly !== true || !["pass", "below_minimum", "insufficient"].includes(raw.status)) throw new Error();
  const generatedAt = utc(raw.generatedAt), processedAt = utc(raw.processedAt);
  const coverage = raw.coverage;
  const types = coverage?.trafficTypes;
  const windowStart = utc(coverage?.firstSampleUtc), windowEnd = utc(coverage?.lastSampleUtc);
  const flowBytes = coverage?.flowBytes, namedBytes = coverage?.destinations?.identifiedBytes;
  const appBytes = coverage?.applications?.identifiedCatalogBytes;
  if (!generatedAt || !processedAt || Math.max(Date.parse(generatedAt), Date.parse(processedAt)) > now + MAX_CLOCK_SKEW_MS ||
      ![flowBytes, namedBytes, appBytes].every(count) || namedBytes > flowBytes || appBytes > namedBytes ||
      (flowBytes ? !windowStart || !windowEnd || windowStart > windowEnd
        : coverage.firstSampleUtc !== null || coverage.lastSampleUtc !== null) ||
      (windowEnd && Date.parse(windowEnd) > Date.parse(generatedAt) + MAX_CLOCK_SKEW_MS) ||
      !record(types?.byType) || !record(types.byConfidence)) throw new Error();
  const totals = emptyCounts();
  const grouped = new Map();
  for (const [type, counts] of Object.entries(types.byType)) {
    if (!record(counts) || !LEVELS.every(level => count(counts[level]))) throw new Error();
    const key = LABELS.has(type) ? type : "other";
    const group = grouped.get(key) ?? emptyCounts();
    for (const level of LEVELS) {
      totals[level] += counts[level];
      group[level] += counts[level];
    }
    grouped.set(key, group);
  }
  const typedBytes = totals.high + totals.medium;
  if (!LEVELS.every(level => count(totals[level]) && totals[level] === types.byConfidence[level]) ||
      typedBytes !== types.typedBytes || totals.low !== types.tentativeBytes || totals.unknown !== types.unknownBytes ||
      typedBytes + totals.low + totals.unknown !== flowBytes) throw new Error();
  const p2p = grouped.get("possible_p2p_video");
  if (p2p && (p2p.high || p2p.medium || p2p.unknown || p2p.low > flowBytes - namedBytes)) throw new Error();
  const rows = [...grouped].map(([key, counts]) => ({
    key, label: LABELS.get(key) ?? "Other types", counts,
    bytes: LEVELS.reduce((sum, level) => sum + counts[level], 0),
  })).filter(row => row.bytes > 0).sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label, "en"));
  const polls = count(raw.polls) && raw.polls <= 9 ? raw.polls : null;
  const notes = Array.isArray(raw.reasons) ? [...new Set(raw.reasons)]
    .map(reason => QUALITY.get(reason)).filter(Boolean) : [];
  if (polls !== null && polls < 9 && !notes.includes(QUALITY.get("poll_gap"))) notes.push("Observation window is incomplete.");
  return { generatedAt, processedAt, windowStart, windowEnd, flowBytes, namedBytes, appBytes, typedBytes,
    p2pBytes: p2p?.low ?? 0, unknownBytes: totals.unknown, polls, notes, rows };
}

export function loadTrafficTypes(dataDir, now = Date.now()) {
  const base = join(dataDir, "traffic-types");
  let report = null;
  let problem = null;
  try {
    const directory = lstatSync(base, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) throw new Error();
    const raw = readSmallJson(join(base, "latest.json"));
    if (raw !== undefined) report = checkedReport(raw, now);
  } catch {
    problem = "The snapshot report is unavailable or invalid.";
  }
  if (!problem) {
    try {
      const watch = readSmallJson(join(base, "watch-state.json"));
      if (watch !== undefined) problem = FAILURES.get(watch?.failure) ?? "The snapshot source is unavailable.";
    } catch {
      problem = "The snapshot source is unavailable.";
    }
  }
  const stale = Boolean(report && now - Math.min(Date.parse(report.generatedAt),
    Date.parse(report.windowEnd ?? report.generatedAt)) > MAX_AGE_MS);
  const observationDelayed = Boolean(report?.windowEnd && now - Date.parse(report.windowEnd) > RECENT_MEASUREMENT_MS);
  /** @type {"source-problem" | "stale" | "current" | "waiting"} */
  const status = problem ? "source-problem" : stale ? "stale" : report?.flowBytes ? "current" : "waiting";
  return { status, problem, stale, observationDelayed, report };
}
