import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { NETWORKS } from "../network-catalog.mjs";
import { canonicalDeviceKey } from "./device-attribution.mjs";
import { namedTraffic } from "./release-view.mjs";
export { loadReleaseQuality } from "./release-view.mjs";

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
  ["p2p_transfer", "P2P / Torrents"],
  ["peer_candidate", "Possible peer transfer"],
  ["bulk_download", "Possible bulk download"],
  ["vpn_possible", "Possible VPN"],
  ["video_conferencing", "Conferencing services"],
  ["software_download", "Software delivery"],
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
const tentative = new Set(["possible_p2p_video", "peer_candidate", "bulk_download", "vpn_possible"]);
const namedOnly = new Set(["video_conferencing", "software_download"]);
function validLevel(key, level) {
  if (key === "p2p_transfer") return level === "medium";
  if (tentative.has(key)) return level === "low";
  if (namedOnly.has(key)) return level === "high" || level === "medium";
  return key === "unknown" ? level === "unknown" : level === "high" || level === "medium";
}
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

function readSmallJson(path, limit = MAX_FILE_BYTES) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error();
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

const ratio = (bytes, total) => total ? bytes / total : null;
const REASONS = new Map([
  ["memory", "Memory pressure"], ["start_memory", "Low startup memory"],
  ["memory_below_100_mib", "Critical memory pressure"], ["iowait", "I/O wait"],
  ["start_window_elapsed", "Startup timeout"], ["load", "System load"],
  ["rss_limit", "Reader memory limit"], ["swap_enabled", "Swap active"],
  ["reader_error", "Reader error"], ["busy", "Reader busy"],
  ["late", "Late start"], ["facts_unavailable", "Flow sample unavailable"],
  ["observer_error", "Reader error"], ["lock_conflict", "Reader busy"],
  ["kernel_drops", "Kernel packet loss"], ["packet_limit", "Packet limit"],
  ["event_limit", "Event limit"], ["no_eligible_leases", "No eligible clients"],
  ["sample_unavailable", "Sample unavailable"], ["disabled", "Disabled"],
]);

function collectorView(raw) {
  if (raw == null) return null;
  const { slots, complete, skipped, missing, reasons } = raw;
  if (slots !== 9 || ![complete, skipped, missing].every(count) || complete + skipped + missing !== slots ||
      !record(reasons) || Object.keys(reasons).length > slots) throw new Error();
  let total = 0;
  const groups = new Map();
  for (const [reason, value] of Object.entries(reasons)) {
    if (!count(value) || !value) throw new Error();
    total += value;
    const label = REASONS.get(reason) ?? "Other guard or reader failure";
    groups.set(label, (groups.get(label) || 0) + value);
  }
  if (total !== skipped) throw new Error();
  return { slots, complete, skipped, missing, reasons: [...groups].map(([label, count]) => ({label, count})) };
}

// A malformed optional estimate must not suppress the verified base report.
function mediaView(raw, unnamedBytes, uploadBytes, downloadBytes) {
  if (!record(raw) || raw.diagnosticOnly !== true || raw.available !== true ||
      raw.status !== "ok" || raw.confidence !== "medium" || !record(raw.byService)) return null;
  const { all, unknown, ambiguous } = raw;
  const { zoom, teams } = raw.byService;
  const fields = ["bytes", "samples", "upBytes", "downBytes"];
  for (const cell of [all, zoom, teams, unknown, ambiguous]) {
    if (!record(cell) || !fields.every(key => count(cell[key])) ||
        cell.upBytes + cell.downBytes !== cell.bytes || cell.samples > cell.bytes ||
        (cell.samples === 0) !== (cell.bytes === 0)) return null;
  }
  if (fields.some(key => zoom[key] + teams[key] !== all[key] || ambiguous[key] > unknown[key]) ||
      [zoom, teams].some(cell => Math.min(cell.upBytes, cell.downBytes) < cell.samples) ||
      all.bytes + unknown.bytes > unnamedBytes || all.upBytes + unknown.upBytes > uploadBytes ||
      all.downBytes + unknown.downBytes > downloadBytes) return null;
  // Only allowlisted aggregates leave the data layer.
  return { confidence: "medium", all: { bytes: all.bytes }, unknown: { bytes: unknown.bytes },
    ambiguous: { bytes: ambiguous.bytes }, byService: { zoom: { bytes: zoom.bytes }, teams: { bytes: teams.bytes } } };
}

function checkedDetail(raw, report, client = false) {
  if (!raw || !report.flowBytes) return null;
  const { flowBytes, namedBytes, appBytes, typedBytes, uploadBytes, downloadBytes,
    udpHttpsBytes, consensusBytes = 0 } = raw;
  const windowStart = utc(raw.windowStart), windowEnd = utc(raw.windowEnd);
  if (!windowStart || !windowEnd || windowStart !== report.windowStart || windowEnd !== report.windowEnd ||
      ![flowBytes, namedBytes, appBytes, typedBytes, uploadBytes, downloadBytes, udpHttpsBytes, consensusBytes].every(count) ||
      !flowBytes || uploadBytes + downloadBytes !== flowBytes || appBytes > namedBytes ||
      namedBytes > flowBytes || typedBytes > flowBytes || udpHttpsBytes > flowBytes - namedBytes ||
      consensusBytes > flowBytes - namedBytes || !Array.isArray(raw.networks) ||
      raw.networks.length > NETWORKS.size) throw new Error();
  for (const field of ["flowBytes", "namedBytes", "appBytes", "typedBytes"]) {
    if (client ? raw[field] > report[field] : raw[field] !== report[field]) throw new Error();
  }
  const seen = new Set(), networks = [];
  let networkBytes = 0, up = 0, down = 0;
  for (const item of raw.networks) {
    const { key, downloadBytes, uploadBytes } = item;
    if (!NETWORKS.has(key) || seen.has(key) || !count(downloadBytes) || !count(uploadBytes)) throw new Error();
    const bytes = downloadBytes + uploadBytes;
    up += uploadBytes;
    down += downloadBytes;
    networkBytes += bytes;
    seen.add(key);
    networks.push({ key, label: NETWORKS.get(key), bytes, uploadBytes, downloadBytes,
      confidence: key === "google" ? "high" : "medium", share: ratio(bytes, flowBytes) });
  }
  const unnamedBytes = flowBytes - namedBytes;
  if (up > uploadBytes || down > downloadBytes || networkBytes > unnamedBytes) throw new Error();
  const bySize = (a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key);
  let fullVps = null;
  if (raw.fullVps) {
    const { flowBytes: total, udpBytes, identifiedBytes, unidentifiedUdpBytes } = raw.fullVps;
    if (![total, udpBytes, identifiedBytes, unidentifiedUdpBytes].every(count) ||
        total > flowBytes || udpBytes > total || identifiedBytes > Math.min(total, namedBytes) ||
        unidentifiedUdpBytes > Math.min(udpBytes, total - identifiedBytes) ||
        udpBytes - unidentifiedUdpBytes > identifiedBytes || total - identifiedBytes > unnamedBytes) throw new Error();
    fullVps = { flowBytes: total, udpBytes, identifiedBytes, unidentifiedUdpBytes };
  }
  const types = [];
  if (client) {
    if (!Array.isArray(raw.types) || raw.types.length > 128) throw new Error();
    let confirmed = 0, possible = 0, peer = 0, named = 0;
    for (const row of raw.types) {
      const { key, confidence, bytes } = row;
      if (!count(bytes) || !["high","medium","low"].includes(confidence) || !LABELS.has(key) ||
          key === "unknown" || !validLevel(key, confidence) ||
          seen.has(key + ":" + confidence)) throw new Error();
      seen.add(key + ":" + confidence);
      if (confidence === "low") possible += bytes;
      else confirmed += bytes;
      if (key === "p2p_transfer") peer += bytes;
      if (namedOnly.has(key)) named += bytes;
      types.push({ key: key + ":" + confidence, label: LABELS.get(key), bytes, confidence, share: ratio(bytes, flowBytes) });
    }
    if (confirmed !== typedBytes || confirmed + possible > flowBytes || possible + peer > unnamedBytes || named > namedBytes) throw new Error();
  }
  const catalogAt = utc(raw.catalogAt);
  const catalogAge = Date.parse(report.processedAt) - Date.parse(catalogAt);
  const catalogAvailable = Boolean(catalogAt && catalogAge >= -MAX_CLOCK_SKEW_MS && catalogAge <= 7 * 86400_000);
  if (client) {
    const all = report.intelligence;
    if (catalogAt !== all.catalogAt || uploadBytes > all.uploadBytes || downloadBytes > all.downloadBytes ||
        unnamedBytes > all.unnamedBytes || udpHttpsBytes > all.udpHttpsBytes ||
        consensusBytes > all.consensusBytes || (fullVps && (!all.fullVps ||
          Object.keys(fullVps).some(key => fullVps[key] > all.fullVps[key])))) throw new Error();
    for (const net of networks) {
      const peer = all.networks.find(item => item.key === net.key);
      if (!peer || net.uploadBytes > peer.uploadBytes || net.downloadBytes > peer.downloadBytes) throw new Error();
    }
    for (const type of types) {
      const peer = report.rows.find(item => item.key === type.key.split(":")[0]);
      if (!peer || type.bytes > peer.counts[type.confidence]) throw new Error();
    }
  }
  if (!catalogAvailable) {
    networks.length = 0;
    networkBytes = 0;
  }
  return { windowStart, windowEnd, flowBytes, namedBytes, appBytes, typedBytes, unnamedBytes, udpHttpsBytes, consensusBytes, catalogAt,
    unknownAppBytes: flowBytes - appBytes - consensusBytes, downloadBytes, uploadBytes, catalogAvailable,
    networkBytes, unresolvedBytes: unnamedBytes - networkBytes, networks: networks.sort(bySize), fullVps,
    shares: { named: ratio(namedBytes, flowBytes), app: ratio(appBytes, namedBytes), typed: ratio(typedBytes, flowBytes),
      network: catalogAvailable ? ratio(networkBytes, flowBytes) : null },
    namedTraffic: client ? null : namedTraffic(raw, raw.catalogGaps ?? null),
    udpServices: client ? null : mediaView(raw.udpServices, unnamedBytes, uploadBytes, downloadBytes),
    types: types.sort(bySize), collector: client ? null : collectorView(raw.collector) };
}

export function loadClientTrafficIntelligence(dataDir, { clientKey }, now = Date.now()) {
  if (typeof clientKey !== "string" || !clientKey || clientKey.length > 256) return null;
  const { report, status } = loadTrafficTypes(dataDir, now);
  if (status !== "current" || !report?.intelligence) return null;
  try {
    const sidecar = readSmallJson(join(dataDir, "traffic-types", "clients.json"), 512 * 1024);
    if (!record(sidecar?.clients) || utc(sidecar.generatedAt) !== report.generatedAt ||
        Object.keys(sidecar.clients).length > 256) return null;
    // The attribution index keeps only the last owner. Read bounded source records
    // so competing claims can veto a digest, including an exact IP key.
    const owners = new Map();
    const aliases = new Set([clientKey]);
    const address = value => {
      const family = isIP(value);
      if (family === 4) return value;
      if (family === 6) return new URL(`http://[${value.split("%", 1)[0]}]/`).hostname;
      return "";
    };
    const claim = (value, owner, candidate) => {
      const pending = [value];
      while (pending.length) {
        const entry = pending.pop();
        if (typeof entry !== "string") {
          if (entry && typeof entry === "object") {
            for (const item of Object.values(entry)) pending.push(item);
          }
          continue;
        }
        const rawIp = entry.trim();
        const ip = address(rawIp);
        if (!ip) continue;
        if (!owners.has(ip)) owners.set(ip, owner);
        else if (owners.get(ip) !== owner) owners.set(ip, null);
        if (candidate && owner === clientKey) aliases.add(rawIp);
      }
    };
    for (const name of ["device-attribution.json", "device-aliases.json", "device-attribution.local.json"]) {
      const source = readSmallJson(join(dataDir, name), 512 * 1024);
      if (source === undefined) continue;
      if (!record(source)) return null;
      const sections = [source.clients, source.devices ?? (source.clients ? undefined : source)];
      for (const section of sections) {
        if (section === undefined) continue;
        if (!record(section)) return null;
        for (const [rawKey, entry] of Object.entries(section)) {
          if (["schema_version", "updated_at", "notes", "clients"].includes(rawKey)) continue;
          if (!record(entry) && typeof entry !== "string") continue;
          const owner = String(entry.client_key || canonicalDeviceKey(rawKey) || rawKey).trim().toLowerCase();
          if (!owner) continue;
          claim([rawKey, owner, entry.label, entry.display_name, entry.owner, entry.name], owner, false);
          for (const field of ["aliases", "observed_ids", "observedIds", "ip_aliases", "ips", "ip", "client_ip"]) {
            claim(entry[field], owner, true);
          }
          for (const field of ["mac_aliases", "macs", "mac", "mac_address"]) claim(entry[field], owner, false);
        }
      }
    }
    const matches = [];
    for (const key of aliases) {
      const ip = address(key.trim());
      if (ip && owners.has(ip) && owners.get(ip) !== clientKey) continue;
      const id = createHash("sha256").update(key).digest("hex");
      if (Object.hasOwn(sidecar.clients, id)) matches.push(sidecar.clients[id]);
    }
    return matches.length === 1 ? checkedDetail(matches[0], report, true) : null;
  } catch {
    return null;
  }
}

function videoView(raw, bytes, detail, summary) {
  if (!detail || !record(raw) || raw.confidence !== "low" ||
      ![raw.bytes, raw.upBytes, raw.downBytes, raw.clientPolls].every(count) ||
      raw.bytes !== bytes || raw.upBytes + raw.downBytes !== bytes ||
      raw.upBytes > detail.uploadBytes || raw.downBytes > detail.downloadBytes ||
      (bytes === 0) !== (raw.clientPolls === 0) || raw.clientPolls > bytes) return null;
  return { confidence: "low", bytes, upBytes: raw.upBytes, downBytes: raw.downBytes,
    share: ratio(bytes, summary.flowBytes), windowEnd: summary.windowEnd };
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
  let namedTypes = 0;
  for (const [type, counts] of Object.entries(types.byType)) {
    if (!record(counts) || !LEVELS.every(level => count(counts[level]))) throw new Error();
    const key = LABELS.has(type) ? type : "other";
    if (LEVELS.some(level => counts[level] && !validLevel(key, level))) throw new Error();
    if (namedOnly.has(key)) namedTypes += counts.high + counts.medium;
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
  const transferBytes = grouped.get("p2p_transfer")?.medium ?? 0;
  if (transferBytes + totals.low > flowBytes - namedBytes || namedTypes > namedBytes) throw new Error();
  const rows = [...grouped].map(([key, counts]) => ({
    key, label: LABELS.get(key) ?? "Other types", counts,
    bytes: LEVELS.reduce((sum, level) => sum + counts[level], 0),
  })).filter(row => row.bytes > 0).sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label, "en"));
  const polls = count(raw.polls) && raw.polls <= 9 ? raw.polls : null;
  const notes = Array.isArray(raw.reasons) ? [...new Set(raw.reasons)]
    .map(reason => QUALITY.get(reason)).filter(Boolean) : [];
  if (polls !== null && polls < 9 && !notes.includes(QUALITY.get("poll_gap"))) notes.push("Observation window is incomplete.");
  const p2pBytes = p2p?.low ?? 0;
  const complete = polls === 9 && Array.isArray(raw.reasons) &&
    raw.reasons.every(reason => reason === "low_volume") &&
    (!Object.hasOwn(raw.intelligence ?? {}, "release") || raw.intelligence.release?.quality?.integrity === "pass");
  const summary = { generatedAt, processedAt, windowStart, windowEnd, flowBytes, namedBytes, appBytes, typedBytes };
  let intelligence = null;
  try {
    const detail = checkedDetail(raw.intelligence, summary);
    if (detail && coverage.applications.consensusBytes !== undefined &&
        detail.consensusBytes !== coverage.applications.consensusBytes) throw new Error();
    if (detail && Object.hasOwn(coverage, "selectedFullVps")) {
      const source = coverage.selectedFullVps;
      if (Boolean(detail.fullVps) !== Boolean(source) ||
          (source && Object.keys(detail.fullVps).some(key => detail.fullVps[key] !== source[key]))) throw new Error();
    }
    intelligence = detail;
  }
  catch { notes.push("Network detail is inconsistent and was withheld."); }
  let collector = intelligence?.collector ?? null;
  if (!flowBytes) {
    try { collector = collectorView(raw.intelligence?.collector); }
    catch { notes.push("Reader diagnostics are inconsistent and were withheld."); }
  }
  const possiblePeerBytes = grouped.get("peer_candidate")?.low ?? 0;
  return { ...summary, p2pBytes, transferBytes, possiblePeerBytes, unknownBytes: totals.unknown, polls, notes, intelligence, collector,
    video: complete ? videoView(coverage.possibleP2pVideo, p2pBytes, intelligence, summary) : null,
    shares: { named: ratio(namedBytes, flowBytes), app: ratio(appBytes, namedBytes), typed: ratio(typedBytes, flowBytes),
      appTotal: ratio(appBytes, flowBytes), transfers: ratio(transferBytes, flowBytes),
      tentative: ratio(totals.low, flowBytes), p2p: ratio(p2pBytes, flowBytes), unknown: ratio(totals.unknown, flowBytes) },
    rows: rows.map(row => ({ ...row, share: ratio(row.bytes, flowBytes) })) };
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
  const recentVideo = status === "current" && !observationDelayed ? report?.video ?? null : null;
  return { status, problem, stale, observationDelayed, report, recentVideo };
}
