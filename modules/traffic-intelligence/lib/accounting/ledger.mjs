import { bucketOutputs, planBucketReplay } from "./bucket-replay.mjs";
import { prepareProfileActivity } from "./profile-activity.mjs";
import { supersededCounters } from "./counter-ownership.mjs";
import { recordDailyCounterVolumes, retainedVolumeRows } from "./daily-counter-volume.mjs";
import { explicitAccessChannel } from "./channels.mjs";
import { recordNetworkBoundary } from "./network-boundary.mjs";
import { DNS_RANGE_TIME, trafficRetentionPolicy } from "./traffic-retention.mjs";
import { previousDayFlows } from "./previous-day.mjs";
import crypto from "node:crypto";
import { classifyDestination } from "../classification.mjs";
import { hasConnectionHost } from "../traffic-name-evidence.mjs";
import { addAppEvidence, splitAppEvidence } from "./app-evidence.mjs";
import { cumulativeClientTrafficToday, buildDashboardAnalyticsFromRows, destinationAttributionCoverage, preparedEvidenceRankings } from "./dashboard-analytics.mjs";
import { addressKeyedClient, ingressObservation, lanReportAddress, loadDeviceAttributions, observedClientLabel, resolveClient } from "./device-attribution.mjs";
import { trafficClassFor } from "./traffic-classification.mjs";
import { bucketStartUtc, mskWindowBounds, mskWindowLabel, parseSourceTimestamp, toMskKey, toUtcIsoFromMskKey } from "./time/window.mjs";
import { CLIENT_TRAFFIC_LANE_TABLES, rebuildClientTrafficLaneReadModels } from "./client-traffic-lanes.mjs";

// Use the same time axis for indexed range reads, preflight and fallback sessions.
const FLOW_TIME = "case when snapshot_type='traffic_facts' then coalesce(nullif(event_ts_utc,''),nullif(event_ts,''),collected_at) else collected_at end";
const SESSION_TIME = "case when source_kind='traffic_facts' then coalesce(nullif(event_ts_utc,''),nullif(last_seen,''),collected_at) else collected_at end";
// Normalized UTC timestamps sort directly. Only parse legacy forms and offsets.
const DNS_TIME = "case when event_ts_utc glob '????-??-??T??:??:??.???Z' then event_ts_utc else strftime('%Y-%m-%dT%H:%M:%fZ',coalesce(nullif(event_ts_utc,''),nullif(event_ts,''),collected_at)) end";
const TRAFFIC_READ_MODEL_TABLES = [
  "client_traffic_5min",
  "client_traffic_hourly",
  "client_traffic_daily",
  "client_traffic_weekly",
  "client_traffic_monthly",
  "client_destination_traffic_5min",
  "client_destination_traffic_hourly",
  "client_destination_traffic_daily",
  "client_destination_traffic_weekly",
  "client_destination_traffic_monthly",
  "dns_log_5min",
  "dns_log_hourly",
  "dns_log_daily",
  "dns_log_weekly",
  "dns_log_monthly",
  ...CLIENT_TRAFFIC_LANE_TABLES,
  "top_clients_window",
  "top_destinations_window",
  "traffic_window_snapshots",
];
const PREPARED_TRAFFIC_CLASSES = ["all", "client", "personal_cloud", "service_background", "unclassified"];

function json(value) {
  return JSON.stringify(value || {});
}

function confidence(value, fallback = "unknown") {
  const normalized = String(value || fallback);
  if (["exact", "observed", "estimated", "dns-interest", "unknown", "mixed"].includes(normalized)) return normalized;
  return fallback;
}

function text(value, fallback = "") {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function number(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseJson(value, fallback = {}) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function lower(value) {
  return text(value).toLowerCase();
}

function suffixMatch(domain, candidate) {
  const a = lower(domain).replace(/^\*\./, "");
  const b = lower(candidate).replace(/^\*\./, "");
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function domainKey(value) {
  return lower(value).replace(/^\*\./, "").replace(/\.$/, "");
}

function inferChannel(row) {
  const access = explicitAccessChannel(row);
  if (access) return access;
  const raw = JSON.stringify(row || {}).toLowerCase();
  const client = text(row.client || row.label || row.profile || row.channel || row.source || "");
  const source = `${raw} ${client.toLowerCase()}`;
  if (source.includes('mobile-client-') || source.includes('report-mobile-profile-')) return 'A/Home Reality';
  if (/\b\/\s*c1\b|\bc1_|channel-c/.test(source)) return "Channel C";
  if (/\b\/\s*b\b|iphone-b|channel-b|xhttp|xray|selected-client/.test(source)) return "Channel B";
  if (source.includes("channel-c")) return "Channel C";
  if (source.includes("channel-b") || source.includes("xhttp") || source.includes("xray") || source.includes("selected-client")) return "Channel B";
  if (source.includes("home_reality") || source.includes("home-reality") || source.includes("reality-in") || source.includes("reality qr")) return "A/Home Reality";
  if (source.includes("br0") || source.includes("lan") || source.includes("wi-fi") || source.includes("wifi") || source.includes("192.168.")) return "Home Wi-Fi/LAN";
  if (/^lan-host-|^unknown device|^iphone|^ipad|^macbook|^apple tv/i.test(client)) return "Home Wi-Fi/LAN";
  return text(row.channel || "Unknown");
}

function isPrivateNetworkAddress(value) {
  const source = text(value).toLowerCase();
  if (!source) return false;
  if (source === "localhost" || source === "::1" || source.startsWith("127.")) return true;
  return source.startsWith("10.")
    || source.startsWith("192.168.")
    || /^172\.(1[6-9]|2\d|3[01])\./.test(source)
    || source.startsWith("169.254.");
}

function isTrustedDeviceCounterSource(row, raw = {}) {
  const ip = text(row.ip || row.client_ip || raw.ip || raw.client_ip);
  if (ip) return isPrivateNetworkAddress(ip);
  const channel = text(row.channel || raw.channel || row.profile || raw.profile).toLowerCase();
  return channel.includes("home wi-fi") || channel.includes("wifi") || channel.includes("lan");
}

function routeFromTraffic(row) {
  if (number(row.via_vps_bytes || row.reality_bytes || row.vps_connections) > 0) return "VPS";
  if (number(row.direct_bytes || row.wan_bytes || row.direct_connections) > 0) return "Direct";
  return text(row.route || "Unknown");
}

function outboundFor(row) {
  const raw = JSON.stringify(row || {});
  if (routeFromTraffic(row) === "Direct") return "direct-out";
  if (/reality-out|stealth-vps|vps/i.test(raw) || routeFromTraffic(row) === "VPS") return "reality-out";
  if (/direct-out|direct|wan/i.test(raw)) return "direct-out";
  return text(row.outbound || row.raw_outbound || "");
}

function visibleIp(row) {
  return text(row.egress_ip || row.exit_ip || row.visible_ip || row.public_ip || row.ip || "");
}

function destinationIp(row) {
  const candidate = text(row.destination_ip || row.ip || "");
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(candidate) ? candidate : "";
}

function isIpLiteral(value) {
  const candidate = text(value).trim();
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(candidate) || (candidate.includes(":") && /^[0-9a-f:.]+$/i.test(candidate));
}

function isPseudoDestination(value) {
  const candidate = text(value).trim();
  if (!candidate) return true;
  const lowerValue = candidate.toLowerCase();
  if (["n/a", "not observed", "unknown", "unknown destination", "client", "no site evidence"].includes(lowerValue)) return true;
  if (["home reality ingress", "a/home reality", "b/xhttp relay", "c/naive ingress"].includes(lowerValue)) return true;
  if (lowerValue.endsWith(" ingress") || lowerValue.includes(" ingress ") || lowerValue.includes(" relay")) return true;
  return false;
}

function isEmptyDestinationValue(value) {
  const lowerValue = text(value).trim().toLowerCase();
  return !lowerValue || ["n/a", "not observed", "unknown", "unknown destination", "client", "no site evidence"].includes(lowerValue);
}

function firstDomainLike(...values) {
  for (const value of values) {
    const candidate = text(value).trim();
    if (!candidate || isIpLiteral(candidate) || isPseudoDestination(candidate)) continue;
    if (candidate.includes(".")) return candidate;
  }
  return "";
}

export function resolvedDnsQname(row = {}, linkedDns = {}) {
  return firstDomainLike(
    row.dns_qname,
    row.qname,
    row.domain,
    linkedDns.domain,
    linkedDns.dns_qname,
    linkedDns.qname
  );
}

export function resolvedTrafficDestination(row = {}, linkedDns = {}) {
  const exactDomain = firstDomainLike(
    row.dns_qname,
    row.qname,
    row.domain,
    linkedDns.domain,
    linkedDns.dns_qname,
    linkedDns.qname,
    row.sni,
    linkedDns.sni
  );
  if (exactDomain) return exactDomain;
  const explicitDestination = firstDomainLike(row.destination, row.app, row.family, linkedDns.destination);
  if (explicitDestination) return explicitDestination;
  const ip = destinationIp(row) || text(linkedDns.destination_ip || linkedDns.answer_ip || row.dns_answer_ip || row.answer_ip || "").trim();
  if (ip) return ip;
  const rawDestination = text(row.destination || linkedDns.destination || "").trim();
  if (rawDestination && !isEmptyDestinationValue(rawDestination)) return rawDestination;
  return "unknown destination";
}

function eventTimestamp(row, collectedAt) {
  return parseSourceTimestamp(row.event_ts_utc || row.event_ts || row.ts || row.timestamp || row.occurred_at || collectedAt);
}

function sourceTimeRaw(row) {
  return text(row?.event_ts_utc || row?.event_ts || row?.ts || row?.timestamp || row?.occurred_at || "");
}

function hasExplicitMillis(raw) {
  return /\.\d{1,9}(?:Z|[+-]\d\d:?\d\d)?$/.test(text(raw));
}

function timestampContract(row, collectedAt) {
  const observedAtUtc = parseSourceTimestamp(collectedAt);
  const raw = sourceTimeRaw(row);
  if (raw) {
    const eventTsUtc = parseSourceTimestamp(raw);
    const precision = hasExplicitMillis(raw) ? "event_ms" : "event_second";
    return {
      eventTsUtc,
      observedAtUtc,
      displayTsUtc: precision === "event_ms" ? eventTsUtc : observedAtUtc,
      timePrecision: precision,
    };
  }
  return {
    eventTsUtc: "",
    observedAtUtc,
    displayTsUtc: observedAtUtc,
    timePrecision: "collector_ms",
  };
}

function hasNumber(value) {
  return value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));
}

function firstNumber(...values) {
  for (const value of values) {
    if (hasNumber(value)) return number(value);
  }
  return 0;
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    if (!hasNumber(value)) continue;
    const parsed = number(value);
    if (parsed > 0) return parsed;
  }
  return 0;
}

function splitByteTotal(row) {
  return number(row?.via_vps_bytes || row?.reality_bytes)
    + number(row?.direct_bytes || row?.wan_bytes)
    + number(row?.unknown_bytes || row?.unresolved_bytes);
}

function aggregateTotalBytes(row) {
  return firstPositiveNumber(row?.bytes, row?.total_bytes, row?.observed_bytes) || splitByteTotal(row);
}

function signedByteSplit(row, route = row?.route, totalBytes = number(row?.bytes || row?.total_bytes)) {
  const evidence = row?.evidence_json ? parseJson(row.evidence_json, {}) : row?.raw || row || {};
  let total = number(totalBytes);
  let explicitVps = hasNumber(row?.via_vps_bytes) || hasNumber(row?.reality_bytes) || hasNumber(evidence.via_vps_bytes) || hasNumber(evidence.reality_bytes);
  let explicitDirect = hasNumber(row?.direct_bytes) || hasNumber(row?.wan_bytes) || hasNumber(evidence.direct_bytes) || hasNumber(evidence.wan_bytes);
  let explicitUnknown = hasNumber(row?.unknown_bytes) || hasNumber(row?.unresolved_bytes) || hasNumber(evidence.unknown_bytes) || hasNumber(evidence.unresolved_bytes);
  let viaVpsBytes = firstNumber(row?.via_vps_bytes, row?.reality_bytes, evidence.via_vps_bytes, evidence.reality_bytes);
  let directBytes = firstNumber(row?.direct_bytes, row?.wan_bytes, evidence.direct_bytes, evidence.wan_bytes);
  let unknownBytes = firstNumber(row?.unknown_bytes, row?.unresolved_bytes, evidence.unknown_bytes, evidence.unresolved_bytes);
  const evidenceHasSplit = hasNumber(evidence.via_vps_bytes) || hasNumber(evidence.reality_bytes)
    || hasNumber(evidence.direct_bytes) || hasNumber(evidence.wan_bytes)
    || hasNumber(evidence.unknown_bytes) || hasNumber(evidence.unresolved_bytes);
  if (total > 0 && !evidenceHasSplit && viaVpsBytes === 0 && directBytes === 0 && unknownBytes === 0) {
    explicitVps = false;
    explicitDirect = false;
    explicitUnknown = false;
  }
  if (total <= 0 && viaVpsBytes + directBytes + unknownBytes > 0) {
    total = viaVpsBytes + directBytes + unknownBytes;
  }
  if (total > 0 && viaVpsBytes === 0 && directBytes === 0 && unknownBytes === 0) {
    explicitVps = hasNumber(evidence.via_vps_bytes) || hasNumber(evidence.reality_bytes) || hasNumber(row?.reality_bytes);
    explicitDirect = hasNumber(evidence.direct_bytes) || hasNumber(evidence.wan_bytes) || hasNumber(row?.wan_bytes);
    explicitUnknown = hasNumber(evidence.unknown_bytes) || hasNumber(evidence.unresolved_bytes) || hasNumber(row?.unresolved_bytes);
  }
  const routeValue = text(route || row?.route, "Unknown").toLowerCase();
  if (!explicitVps && !explicitDirect && !explicitUnknown) {
    if (routeValue === "vps") viaVpsBytes = total;
    else if (routeValue === "direct") directBytes = total;
    else unknownBytes = total;
  } else if (!explicitUnknown) {
    unknownBytes = total - viaVpsBytes - directBytes;
  }
  return { totalBytes: total, viaVpsBytes, directBytes, unknownBytes };
}

function rawSplitValues(row = {}, raw = row?.raw || {}) {
  return {
    via_vps_bytes: firstNumber(row?.via_vps_bytes, row?.reality_bytes, raw?.via_vps_bytes, raw?.reality_bytes),
    direct_bytes: firstNumber(row?.direct_bytes, row?.wan_bytes, raw?.direct_bytes, raw?.wan_bytes),
    unknown_bytes: firstNumber(row?.unknown_bytes, row?.unresolved_bytes, raw?.unknown_bytes, raw?.unresolved_bytes),
  };
}

function hasAnyExplicitSplit(row = {}, raw = row?.raw || {}) {
  const rawExplicit = hasNumber(raw?.via_vps_bytes) || hasNumber(raw?.reality_bytes)
    || hasNumber(raw?.direct_bytes) || hasNumber(raw?.wan_bytes)
    || hasNumber(raw?.unknown_bytes) || hasNumber(raw?.unresolved_bytes);
  if (rawExplicit) return true;
  const split = rawSplitValues(row, raw);
  return split.via_vps_bytes !== 0 || split.direct_bytes !== 0 || split.unknown_bytes !== 0;
}

function invalidExplicitSplit(row = {}, raw = row?.raw || {}, totalBytes = aggregateTotalBytes(row)) {
  if (!hasAnyExplicitSplit(row, raw)) return false;
  const split = rawSplitValues(row, raw);
  if (split.via_vps_bytes < 0 || split.direct_bytes < 0 || split.unknown_bytes < 0) return true;
  const hasExplicitUnknown = hasNumber(row?.unknown_bytes) || hasNumber(row?.unresolved_bytes)
    || hasNumber(raw?.unknown_bytes) || hasNumber(raw?.unresolved_bytes);
  const explicitSum = split.via_vps_bytes + split.direct_bytes + split.unknown_bytes;
  if (hasExplicitUnknown && explicitSum !== number(totalBytes)) return true;
  if (!hasExplicitUnknown && split.via_vps_bytes + split.direct_bytes > number(totalBytes)) return true;
  return false;
}

function legacyReportDerivedTrafficFact(row = {}, raw = row?.raw || {}) {
  const basis = lower(raw?.allocation_basis || row?.allocation_basis || row?.source_log || "");
  const evidence = lower(raw?.evidence_level || row?.evidence_level || "");
  const sourceText = lower(JSON.stringify({
    sources: raw?.sources || row?.sources || "",
    source: raw?.source || row?.source || "",
    client: raw?.client || row?.client || "",
    client_label: raw?.client_label || row?.client_label || "",
  }));
  if (basis === "connection_share") return true;
  if (evidence === "domain_or_sni") return true;
  if (sourceText.includes("traffic-report")) return true;
  if (sourceText.includes("report-mobile-profile-")) return true;
  return false;
}

function splitInvariantHolds(split) {
  return split.totalBytes >= 0
    && split.viaVpsBytes >= 0
    && split.directBytes >= 0
    && split.unknownBytes >= 0
    && split.totalBytes === split.viaVpsBytes + split.directBytes + split.unknownBytes;
}

function trafficAggregateEligibility(row = {}, raw = row?.raw || {}, split = signedByteSplit(row)) {
  const snapshotType = text(row?.snapshot_type || raw?.snapshot_type || "");
  if (snapshotType === "traffic_facts" && legacyReportDerivedTrafficFact(row, raw)) {
    return { eligible: false, reason: "legacy_report_derived" };
  }
  if (invalidExplicitSplit(row, raw, split.totalBytes)) {
    return { eligible: false, reason: "invalid_explicit_split" };
  }
  if (!splitInvariantHolds(split)) {
    return { eligible: false, reason: "invalid_split_invariant" };
  }
  return { eligible: true, reason: "ok" };
}

function flowTrafficClass(row) {
  return trafficClassFor({ ...row, raw: row?.raw || row });
}

function intendedRoute(row) {
  const route = text(row?.intended_route || row?.route || "");
  if (["VPS", "Direct"].includes(route)) return route;
  return "Unknown";
}

function routeStatus(row) {
  const value = text(row?.route_status || "").toLowerCase();
  if (["verified", "counter_allocated", "intent_only", "mismatch", "unknown"].includes(value)) return value;
  const verification = text(row?.route_verification || "").toLowerCase();
  if (["verified_vps", "verified_direct"].includes(verification)) return "verified";
  if (verification === "counter_allocated" || verification === "ingress_route_allocated") return "counter_allocated";
  if (verification === "intent_only") return "intent_only";
  if (verification === "mismatch") return "mismatch";
  return "unknown";
}

function dnsStatus(row) {
  const value = text(row?.dns_status || "").toLowerCase();
  if (["exact", "shared", "no_match", "approximate_ts"].includes(value)) return value;
  const confidenceValue = text(row?.dns_link_confidence || "").toLowerCase();
  if (confidenceValue === "no_dns_match") return "no_match";
  if (confidenceValue === "low") return "shared";
  if (text(row?.dns_ts_source || "").toLowerCase() === "snapshot_approx") return "approximate_ts";
  return confidenceValue ? "exact" : "no_match";
}

function dnsTsSource(row) {
  return text(row?.dns_ts_source || row?.ts_source || "");
}

function destinationKeyFor(row) {
  const value = resolvedTrafficDestination(row).trim().toLowerCase();
  return value || "unknown";
}

function destinationKindFor(row) {
  const key = destinationKeyFor(row);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(key) || (key.includes(":") && /^[0-9a-f:.]+$/i.test(key))) return "ip";
  return "domain";
}

// These fixed INSERTs run once per fact in a synchronous transaction.
// Each prepared statement owns native SQLite memory until it is finalized.
// Share the few SQL templates per connection, never data or bound parameters.
const writerStatements = new WeakMap();
function writeStatement(db, sql) {
  let statements = writerStatements.get(db);
  if (!statements) {
    statements = new Map();
    writerStatements.set(db, statements);
  }
  if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
  return statements.get(sql);
}

function syncTrafficIntelligence(db, snapshotId, collectedAt, fact) {
  const classification = classifyDestination(fact);
  const destinationKey = destinationKeyFor(fact);
  const kind = destinationKindFor(fact);
  const value = text(fact.dns_qname || fact.domain || fact.destination || fact.destination_ip || destinationKey);
  const normalizedValue = destinationKey;
  const now = collectedAt || new Date().toISOString();
  const sources = classification.evidence_sources || [];
  const evidence = {
    fact_id: fact.fact_id,
    route: fact.route,
    intended_route: fact.intended_route,
    route_verification: fact.route_verification,
    route_status: fact.route_status,
    dns_link_confidence: fact.dns_link_confidence,
    dns_status: fact.dns_status,
  };
  writeStatement(db, `
    insert into destination_enrichment(destination_key, kind, value, normalized_value, category, provider, action_hint,
      traffic_class, traffic_lane, dns_category, traffic_role, traffic_purpose, decision_hint, human_explanation, source, confidence, reason_code,
      sources_json, evidence_sources_json, evidence_json, first_seen, last_seen, expires_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
    on conflict(destination_key) do update set
      kind = excluded.kind,
      value = excluded.value,
      normalized_value = excluded.normalized_value,
      category = excluded.category,
      provider = excluded.provider,
      action_hint = excluded.action_hint,
      traffic_class = excluded.traffic_class,
      traffic_lane = excluded.traffic_lane,
      dns_category = excluded.dns_category,
      traffic_role = excluded.traffic_role,
      traffic_purpose = excluded.traffic_purpose,
      decision_hint = excluded.decision_hint,
      human_explanation = excluded.human_explanation,
      source = excluded.source,
      confidence = excluded.confidence,
      reason_code = excluded.reason_code,
      sources_json = excluded.sources_json,
      evidence_sources_json = excluded.evidence_sources_json,
      evidence_json = excluded.evidence_json,
      last_seen = excluded.last_seen
  `).run(
    destinationKey,
    kind,
    value,
    normalizedValue,
    classification.category,
    classification.provider,
    classification.action_hint || classification.decision_hint,
    classification.traffic_class,
    classification.traffic_lane,
    classification.dns_category,
    classification.traffic_role,
    classification.traffic_purpose,
    classification.decision_hint,
    classification.human_explanation,
    "local_rules",
    classification.confidence,
    classification.reason_code,
    JSON.stringify(sources),
    JSON.stringify(sources),
    JSON.stringify(evidence),
    now,
    now
  );

  const actionable = new Set(["block_candidate", "ask_user", "route_vps_candidate", "direct_candidate", "investigate"]);
  if (!actionable.has(classification.decision_hint)) return;
  const candidateId = crypto.createHash("sha256")
    .update([snapshotId, destinationKey, fact.client_key || "", classification.decision_hint, classification.reason_code].join("|"))
    .digest("hex")
    .slice(0, 32);
  writeStatement(db, `
    insert or replace into decision_candidates(candidate_id, snapshot_id, destination_key, client_key, client_ip,
      proposed_action, confidence, reason_code, explanation, status, applied, created_at_utc, updated_at_utc, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
  `).run(
    candidateId,
    snapshotId,
    destinationKey,
    text(fact.client_key || ""),
    text(fact.client_ip || ""),
    classification.decision_hint,
    classification.confidence,
    classification.reason_code,
    classification.human_explanation,
    now,
    now,
    JSON.stringify({ ...evidence, category: classification.category, traffic_class: classification.traffic_class, traffic_lane: classification.traffic_lane, dns_category: classification.dns_category })
  );
}

function isConcreteDestination(value) {
  const normalized = lower(value);
  const pseudo = new Set([
    "unknown destination",
    "unknown",
    "n/a",
    "client",
    "no site evidence",
    "other / uncategorized",
    "ip-only destination",
    "ip only",
    "unknown ip",
    "unknown ip only",
    "home reality ingress",
    "encrypted ingress traffic",
  ]);
  return Boolean(normalized && !pseudo.has(normalized));
}

function registryHasClient(registry, key) {
  return Boolean(key && registry?.clients?.[key]);
}

function normalizedHint(value) {
  return lower(value).replace(/-/g, ":");
}

function registeredClientResult(registry, key, row, matchedBy = "runtime_hint") {
  const entry = registry?.clients?.[key];
  if (!entry) return null;
  return {
    registered: true,
    client_key: key,
    client_label: entry.label || text(row?.client_label || row?.label || key, key),
    device_key: entry.device_key || key,
    channel: text(entry.primary_channel || entry.channel || row?.channel || inferChannel(row?.raw || row), "Unknown"),
    matched_by: matchedBy,
  };
}

function buildInventoryNetworkHints(db, registry = loadDeviceAttributions()) {
  const hints = new Map();
  try {
    const rows = db.prepare("select device_key, label, ip, hostname, mac, aliases_json, profile, channel, evidence_json from device_inventory").all();
    for (const device of rows) {
      // Only an independently registered address or MAC can resolve a
      // previous address-only observation, never its projected owner.
      const raw = parseJson(device.evidence_json, {});
      if (ingressObservation(device, raw)) continue;
      const row = addressKeyedClient(raw) ? { ip: raw.client_ip, mac: raw.mac || raw.mac_address } : device;
      const aliases = parseJson(row.aliases_json, []);
      if (lanReportAddress({ ...row, aliases })) continue;
      const resolved = resolveClient({
        ...row,
        client: row.device_key || row.label || row.profile || "",
        raw: { profile: row.profile, client: row.device_key, ip: row.ip, mac: row.mac },
        aliases,
      }, registry);
      if (!registryHasClient(registry, resolved.client_key)) continue;
      for (const candidate of [row.ip, row.mac, row.hostname, row.device_key, row.label, row.profile, ...aliases]) {
        const key = normalizedHint(candidate);
        if (!key) continue;
        if (hints.has(key) && hints.get(key) !== resolved.client_key) hints.set(key, "");
        else hints.set(key, resolved.client_key);
      }
    }
  } catch {
    return hints;
  }
  return hints;
}

function resolveOperatorClient(row, registry = loadDeviceAttributions(), networkHints = new Map()) {
  const raw = row?.raw || {};
  // Never reuse an earlier display identity when replaying an address-keyed fact.
  if (addressKeyedClient(raw)) {
    row = { ...raw, raw };
  }
  const sourceChannel = explicitAccessChannel(row);
  const resolved = resolveClient({
    ...row,
    raw,
    client: row?.client_key || row?.device_key || row?.client || raw.client || "",
    label: row?.client_label || row?.label || raw.label || raw.client || "",
    profile: raw.profile || row?.profile || row?.device_key || "",
    client_ip: row?.client_ip || raw.client_ip || raw.ip || "",
    ip: row?.client_ip || raw.client_ip || raw.ip || "",
    mac: row?.mac || raw.mac || raw.mac_address || "",
  }, registry);
  const registered = registryHasClient(registry, resolved.client_key);
  if (!registered) {
    for (const candidate of [row?.client_ip, row?.ip, row?.source_ip, row?.mac, row?.device_key, raw.client_ip, raw.ip, raw.source_ip, raw.mac, raw.mac_address]) {
      const key = networkHints.get(normalizedHint(candidate));
      const hinted = registeredClientResult(registry, key, row, "device_inventory_network_hint");
      if (hinted) return { ...hinted, channel: sourceChannel || hinted.channel };
    }
  }
  return {
    registered,
    client_key: registered ? resolved.client_key : text(row?.client_key || row?.client || raw.profile || raw.client || row?.client_ip || "Unknown client"),
    client_label: registered ? resolved.client_label : observedClientLabel({ ...raw, ...row }),
    device_key: registered ? resolved.device_key : "",
    channel: sourceChannel || (registered ? text(resolved.client_channel || row?.channel || inferChannel(raw), "Unknown") : text(row?.channel || inferChannel(raw), "Unknown")),
    matched_by: resolved.matched_by || "unmatched",
  };
}

function isOperatorTrafficRow(row, registry = loadDeviceAttributions()) {
  if (number(row?.bytes || row?.total_bytes) <= 0) return false;
  if (!["client", "personal_cloud"].includes(row?.traffic_class)) return false;
  if (String(row?.confidence || "").toLowerCase() === "dns-interest") return false;
  const key = text(row?.client_key);
  return registryHasClient(registry, key) || Boolean(key && !/^(unknown|source|router|system|channel\b|a\/home reality|home reality$)/i.test(key));
}

function insertCollectorWarning(db, type, collectedAt, message, evidence = {}) {
  db.prepare(
    "insert into collector_errors(run_id, type, collected_at, command, message, output_sample) values (?, ?, ?, ?, ?, ?)"
  ).run(null, type, collectedAt || new Date().toISOString(), "normalize", message, JSON.stringify(evidence).slice(0, 1000));
}

function maybeLogCounterDrift(db, collectedAt, row, split) {
  if (split.unknownBytes >= 0) return;
  insertCollectorWarning(db, "counter_drift", collectedAt, "traffic counters exceed total bytes", {
    client: row.client || row.label || "",
    destination: row.destination || row.domain || row.app || "",
    total_bytes: split.totalBytes,
    via_vps_bytes: split.viaVpsBytes,
    direct_bytes: split.directBytes,
    unknown_bytes: split.unknownBytes,
  });
}

export function rebuildHourlyAggregates(db) {
  // Keep the last complete generation visible until every route has been written.
  return db.transaction(() => replaceHourlyAggregates(db))();
}

function replaceHourlyAggregates(db) {
  db.prepare("delete from hourly_traffic").run();
  const preparedRows = db
    .prepare(
      `select hour_start_utc as hour_key,
              coalesce(nullif(route, ''), 'Unknown') as route,
              sum(bytes) as bytes,
              sum(flows) as flows,
              count(distinct nullif(client_key, '')) as clients
         from client_traffic_hourly
        group by hour_key, route`
    )
    .all();
  if (preparedRows.length > 0) {
    const insert = db.prepare(
      `insert into hourly_traffic(hour_key, route, bytes, flows, clients, updated_at)
       values (?, ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    for (const row of preparedRows) {
      insert.run(row.hour_key, row.route || "Unknown", number(row.bytes), number(row.flows), number(row.clients), now);
    }
    return;
  }
  const rows = db
    .prepare(
      `select substr(collected_at, 1, 13) || ':00:00Z' as hour_key,
              coalesce(nullif(route, ''), 'Unknown') as route,
              sum(bytes) as bytes,
              count(*) as flows,
              count(distinct client) as clients
         from normalized_flows
        group by hour_key, route`
    )
    .all();
  const insert = db.prepare(
    `insert into hourly_traffic(hour_key, route, bytes, flows, clients, updated_at)
     values (?, ?, ?, ?, ?, ?)`
  );
  const now = new Date().toISOString();
  for (const row of rows) {
    insert.run(row.hour_key, row.route || "Unknown", number(row.bytes), number(row.flows), number(row.clients), now);
  }
}

function flowRollupKey(row) {
  const accountingBucket = row.raw?.accounting_bucket || row.raw?.device_counter || row.accounting_bucket;
  return [
    accountingBucket ? "" : row.raw?.flow_group_key,
    accountingBucket ? "bucket" : "",
    row.channel,
    accountingBucket ? "" : row.raw?.profile,
    accountingBucket ? row.client_key : (row.raw?.client || row.client || row.client_key),
    accountingBucket ? "" : row.destination,
    accountingBucket ? "" : row.route,
    row.confidence,
    row.traffic_class,
  ].filter(Boolean).join("|").toLowerCase();
}

function routeFromAggregate(row) {
  const vps = number(row.via_vps_bytes);
  const direct = number(row.direct_bytes);
  const unknown = number(row.unknown_bytes);
  const count = [vps > 0, direct > 0, unknown > 0].filter(Boolean).length;
  if (count > 1) return "Mixed";
  if (vps > 0) return "VPS";
  if (direct > 0) return "Direct";
  if (unknown > 0) return "Unknown";
  return text(row.route, "Unknown");
}

function bucketRangeEndUtc(endUtc, granularity) {
  const bucket = bucketStartUtc(endUtc, granularity);
  if (Date.parse(bucket) === Date.parse(endUtc)) return endUtc;
  if (granularity === "week") return isoPlusMs(bucket, 7 * 86400000);
  if (granularity === "month") {
    const [year, month] = toMskKey(bucket, "month").split("-").map((part) => Number(part));
    const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
    return toUtcIsoFromMskKey(nextMonth, "month");
  }
  const ms = granularity === "day" ? 86400000 : granularity === "5min" ? 300000 : 3600000;
  return isoPlusMs(bucket, ms);
}

function isoMinusHours(iso, hours) {
  return new Date(Date.parse(iso) - hours * 3600000).toISOString();
}

function aggregateDirtyStart(db, now) {
  const monthStart = mskWindowBounds("month", now).startUtc;
  const hasAggregates = db.prepare("select 1 from client_traffic_5min limit 1").get()
    || db.prepare("select 1 from client_destination_traffic_5min limit 1").get();
  const todayStart = mskWindowBounds("today", now).startUtc;
  // After a gap longer than fine retention the daily billing history may be
  // the only remaining source. Never rebuild it from an empty fine layer.
  const { compact, rawDays } = trafficRetentionPolicy();
  if (!hasAggregates) {
    const hasDaily = compact && (db.prepare("select 1 from client_traffic_daily limit 1").get()
      || db.prepare("select 1 from client_destination_traffic_daily limit 1").get());
    return hasDaily ? todayStart : monthStart;
  }
  const hours = Math.max(1, number(process.env.GHOSTROUTE_ROLLUP_REBUILD_HOURS || 6));
  const rollingStart = isoMinusHours(now, hours);
  const ordinaryStart = Date.parse(rollingStart) > Date.parse(todayStart) ? rollingStart : todayStart;
  const interval = db.prepare(`select min(json_extract(raw_json, '$.interval_start_utc')) as start
    from normalized_flows where snapshot_type = 'traffic_facts'
    and snapshot_id = (select max(snapshot_id) from normalized_flows where snapshot_type = 'traffic_facts')
    and json_valid(raw_json) and json_extract(raw_json, '$.destination_kind') = 'unattributed_counter'`).get();
  // Extending an interval can supersede a partial observation older than the
  // rolling rebuild horizon. Rebuild its original range as well.
  const start = interval?.start && interval.start < ordinaryStart ? (interval.start < monthStart ? monthStart : interval.start) : ordinaryStart;
  return compact && start < isoMinusHours(now, rawDays * 24) ? todayStart : start;
}

function flowFactsFromNormalized(db, startUtc, endUtc) {
  const registry = loadDeviceAttributions();
  const networkHints = buildInventoryNetworkHints(db, registry);
  // Keep the winning projection, never a complete array of evidence JSON.
  // Choose the latest publication even if it rejects a previously valid fact.
  function readRows(cursor) {
    const latest = new Map();
    const legacy = [];
    for (const row of cursor) {
      if (row.snapshot_type !== "traffic_facts") {
        if (!latest.size) legacy.push(row);
        continue;
      }
      const raw = parseJson(row.raw_json, {});
      const stableKey = text(
        raw.fact_id ||
          [
            row.snapshot_type,
            raw.allocation_basis || row.source_log || "",
            row.display_ts_utc || row.event_ts_utc || row.event_ts || row.collected_at,
            row.client_ip,
            row.destination_ip || row.destination,
            row.destination_port,
            row.route,
            row.bytes,
          ].join("|")
      );
      const old = latest.get(stableKey);
      if (old && (old.time > row.collected_at || (old.time === row.collected_at && old.id > row.rowid))) continue;
      if (!latest.size) legacy.length = 0;
      latest.set(stableKey, {
        time: row.collected_at, id: row.rowid, fact: project(row, raw),
        counter: raw.destination_kind === "unattributed_counter" && raw.sample_id,
      });
    }
    const compare = (a, b) => a.time.localeCompare(b.time) || a.id - b.id;
    if (latest.size) return Array.from(latest.values()).sort(compare);
    return legacy.map(row => {
      const raw = parseJson(row.raw_json, {});
      return { time: row.collected_at, id: row.rowid, legacy: true, fact: project(row, raw),
        counter: raw.destination_kind === "unattributed_counter" && raw.sample_id };
    }).sort(compare);
  }

  function project(row, raw) {
    if (raw.accounting_bucket) return null;
    if (raw.allocation_basis === 'home_reality_connection_share') {
      // Retained estimates preserve the measured profile total, but their
      // connection-count distribution proves neither app bytes nor routes.
      raw = { ...raw, destination_kind: "unattributed_counter", measurement_role: "volume" };
      row = { ...row, route: 'Unknown', via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: row.bytes };
    }
    const aggregateTime = parseSourceTimestamp(row.aggregate_time);
    const source = { ...raw, ...row };
    const trafficClass = text(row.traffic_class || flowTrafficClass(source), "client");
    const split = signedByteSplit(source, row.route, number(row.bytes));
    const eligibility = trafficAggregateEligibility(row, raw, split);
    if (!eligibility.eligible) return null;
    const destination = resolvedTrafficDestination(source);
    const clientKey = text(raw.client_key || row.device_key || raw.device_key || raw.profile || raw.client || row.client || row.client_ip || "Unknown client");
    const resolved = resolveOperatorClient({
      ...row,
      raw,
      client_key: clientKey,
      client_label: raw.client_label || row.client || clientKey,
      device_key: row.device_key || raw.device_key || raw.device_id || "",
      client_ip: row.client_ip || raw.client_ip || "",
    }, registry, networkHints);
    const fact = {
      rowid: row.rowid,
      snapshot_id: row.snapshot_id,
      collected_at: aggregateTime,
      last_seen: parseSourceTimestamp(row.event_ts || row.collected_at),
      client_key: resolved.client_key,
      client_label: resolved.client_label,
      channel: resolved.channel || text(row.channel || inferChannel(raw), "Unknown"),
      destination,
      destination_key: raw.destination_kind === 'unattributed_counter' ? '' : destination,
      route: text(row.route || routeFromTraffic(raw), "Unknown"),
      intended_route: text(row.intended_route || raw.intended_route || row.route || routeFromTraffic(raw), "Unknown"),
      route_verification: text(row.route_verification || raw.route_verification || "unknown"),
      route_status: text(row.route_status || raw.route_status || "unknown"),
      matched_ipset: text(row.matched_ipset || raw.matched_ipset || ""),
      confidence: confidence(row.confidence),
      traffic_class: trafficClass,
      bytes: split.totalBytes,
      via_vps_bytes: split.viaVpsBytes,
      direct_bytes: split.directBytes,
      unknown_bytes: split.unknownBytes,
      connections: number(row.connections),
      accounting_bucket: Boolean(raw.accounting_bucket) || raw.destination_kind === 'unattributed_counter',
      measurement_role: raw.measurement_role || 'volume',
      raw,
    };
    if (fact.accounting_bucket && row.snapshot_type === "traffic_facts") {
      // Publication order is independent of the endpoint's measurement time.
      fact.publication_time = row.collected_at;
    }
    if (row.snapshot_type === "traffic_facts" && raw.evidence_level === "flow_sample" &&
        !fact.accounting_bucket && raw.allocation_basis !== "home_reality_connection_share") {
      // Classify while the original proof is available. The counter pass
      // still needs the originating address, not the embedded sample.
      const evidence = {};
      addAppEvidence(evidence, fact);
      if (evidence.app_parts) fact.app_parts = evidence.app_parts;
      fact.raw = { client_ip: raw.client_ip, source_ip: raw.source_ip };
    }
    return fact;
  }

  let sourceRows = db
    .prepare(
      `select rowid, *, ${FLOW_TIME} as aggregate_time
         from normalized_flows
        where ${FLOW_TIME} >= ? and ${FLOW_TIME} < ?`
    )
    .iterate(startUtc, endUtc);
  let selected = readRows(sourceRows);
  if (!selected.length) {
    sourceRows = db
      .prepare(
        `select rowid, snapshot_id, source_kind as snapshot_type, collected_at, client, client_ip, device_key, channel,
                destination, destination_ip, destination_port, route, confidence, bytes, connections,
                protocol, dns_qname, dns_answer_ip, sni, outbound, matched_rule, policy as rule_set,
                egress_ip, egress_asn, egress_country, last_seen as event_ts, ts_confidence,
                source_kind as source_log, traffic_class, via_vps_bytes, direct_bytes, unknown_bytes,
                evidence_json as raw_json, ${SESSION_TIME} as aggregate_time
           from flow_sessions
          where ${SESSION_TIME} >= ? and ${SESSION_TIME} < ?
          order by collected_at asc, rowid asc`
      )
      .iterate(startUtc, endUtc);
    selected = readRows(sourceRows);
  }
  const hasTrafficFacts = selected.length > 0 && !selected[0].legacy;
  const counterSamples = new Set();
  for (const { counter, fact } of selected) {
    if (counter && fact?.measurement_role === "volume") counterSamples.add(counter);
  }
  const rows = selected.map(item => item.fact).filter(row => row &&
    !(row.raw.allocation_basis === "home_reality_connection_share" && counterSamples.has(row.raw.sample_id)));
  selected = null;
  if (hasTrafficFacts) {
    // A live observation can be replaced by a single interval or several
    // adjacent intervals from a later publication of the same counter.
    // Completed streams can overlap or share timestamps. Their fact IDs
    // already remove replays, and their intervals own no other flow's bytes.
    const counterIntervals = rows.filter(({ accounting_bucket, measurement_role, raw }) =>
      accounting_bucket && measurement_role === "volume" && raw.interval_start_utc && raw.interval_end_utc &&
      raw.measurement_kind !== 'completed_stream' && raw.measurement_scope !== 'completed_stream' &&
      raw.evidence_level !== 'caddy_connect_stream' && raw.allocation_basis !== 'completed_proxy_stream');
    const counterGroups = new Map();
    for (const row of counterIntervals) {
      const source = row.raw.client_ip || row.raw.source_ip || row.raw.profile || row.raw.client_key || "";
      const key = JSON.stringify([row.client_key, row.channel, row.raw.measurement_scope, source]);
      const list = counterGroups.get(key) || [];
      list.push(row);
      counterGroups.set(key, list);
    }
    const superseded = new Set();
    for (const list of counterGroups.values()) {
      for (const row of supersededCounters(list)) superseded.add(row);
      // Only surviving intervals can own an equal or nested observation.
      list.sort((a, b) => Date.parse(a.raw.interval_start_utc) - Date.parse(b.raw.interval_start_utc)
        || Date.parse(b.raw.interval_end_utc) - Date.parse(a.raw.interval_end_utc) || b.rowid - a.rowid);
      let coveredEnd = -Infinity;
      for (const row of list) {
        if (superseded.has(row)) continue;
        const end = Date.parse(row.raw.interval_end_utc);
        if (!(Date.parse(row.raw.interval_start_utc) < end)) continue;
        if (end <= coveredEnd) superseded.add(row);
        else coveredEnd = end;
      }
    }
    const ownedRows = rows.filter((row) => !superseded.has(row));
    const intervals = new Map();
    for (const row of counterIntervals) {
      if (superseded.has(row)) continue;
      const key = JSON.stringify([row.client_key, row.channel, row.raw.client_ip || row.raw.source_ip || '']);
      const list = intervals.get(key) || [];
      list.push([Date.parse(row.raw.interval_start_utc), Date.parse(row.raw.interval_end_utc)]);
      intervals.set(key, list);
    }
    for (const row of ownedRows) {
      if (row.publication_time !== undefined) delete row.publication_time;
      row.total_bytes = row.bytes;
      if (!row.accounting_bucket) {
        const key = JSON.stringify([row.client_key, row.channel, row.raw.client_ip || row.raw.source_ip || ""]);
        const time = Date.parse(row.collected_at);
        if (intervals.get(key)?.some(([start, end]) => time > start && time <= end)) row.measurement_role = "detail";
      }
    }
    return ownedRows;
  }
  const grouped = new Map();
  for (const row of rows) {
    const key = flowRollupKey(row);
    const list = grouped.get(key) || [];
    list.push(row);
    grouped.set(key, list);
  }
  const facts = [];
  for (const list of grouped.values()) {
    const ordered = list.sort((a, b) => Date.parse(a.collected_at) - Date.parse(b.collected_at));
    let previous = null;
    for (const sample of ordered) {
      const first = !previous;
      const bytes = first ? sample.bytes : Math.max(0, sample.bytes - previous.bytes);
      const viaVps = first ? sample.via_vps_bytes : Math.max(0, sample.via_vps_bytes - previous.via_vps_bytes);
      const direct = first ? sample.direct_bytes : Math.max(0, sample.direct_bytes - previous.direct_bytes);
      let unknown = first ? sample.unknown_bytes : Math.max(0, sample.unknown_bytes - previous.unknown_bytes);
      previous = sample;
      if (bytes !== viaVps + direct + unknown) unknown = bytes - viaVps - direct;
      if (bytes < 0 || viaVps < 0 || direct < 0 || unknown < 0 || bytes !== viaVps + direct + unknown) continue;
      if (bytes <= 0 && viaVps <= 0 && direct <= 0 && unknown <= 0 && sample.connections <= 0) continue;
      facts.push({
        ...sample,
        bytes,
        total_bytes: bytes,
        via_vps_bytes: viaVps,
        direct_bytes: direct,
        unknown_bytes: unknown,
        route: routeFromAggregate({ ...sample, via_vps_bytes: viaVps, direct_bytes: direct, unknown_bytes: unknown }),
      });
    }
  }
  return facts;
}

function addToGroup(map, key, seed, row) {
  const current = map.get(key) || { ...seed, bytes: 0, total_bytes: 0, via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: 0, observed_bytes: 0, attributed_bytes: 0, flows: 0, connections: 0 };
  const rowTotal = aggregateTotalBytes(row);
  const split = signedByteSplit(row, row?.route, rowTotal);
  if (!trafficAggregateEligibility(row, row?.raw || row, split).eligible) return current;
  current.bytes += rowTotal;
  current.total_bytes += rowTotal;
  current.via_vps_bytes += number(row.via_vps_bytes);
  current.direct_bytes += number(row.direct_bytes);
  current.unknown_bytes += number(row.unknown_bytes);
  current.observed_bytes += number(row.observed_bytes ?? (row.traffic_class === "client" ? rowTotal : 0));
  current.attributed_bytes += number(row.attributed_bytes ?? (row.accounting_bucket ? 0 : rowTotal));
  current.flows += number(row.flows || 1);
  current.connections += number(row.connections);
  if (row.last_seen > current.last_seen) current.last_seen = row.last_seen;
  if (row.collected_at > current.collected_at) current.collected_at = row.collected_at;
  if (seed.destination_key || seed.destination) addAppEvidence(current, row);
  current.route = routeFromAggregate(current);
  map.set(key, current);
  return current;
}

const trafficPeriodMeta = {
  week: { table: "client_traffic_weekly", keyColumn: "week_msk_key", timeColumn: "week_start_utc", granularity: "week" },
  month: { table: "client_traffic_monthly", keyColumn: "month_msk_key", timeColumn: "month_start_utc", granularity: "month" },
};

const destinationRollupMeta = {
  hour: {
    sourceTable: "client_destination_traffic_5min",
    sourceKey: "bucket_msk_key",
    sourceTime: "bucket_start_utc",
    table: "client_destination_traffic_hourly",
    keyColumn: "hour_msk_key",
    timeColumn: "hour_start_utc",
    granularity: "hour",
  },
  day: {
    sourceTable: "client_destination_traffic_hourly",
    sourceKey: "hour_msk_key",
    sourceTime: "hour_start_utc",
    table: "client_destination_traffic_daily",
    keyColumn: "day_msk_key",
    timeColumn: "day_start_utc",
    granularity: "day",
  },
  week: {
    sourceTable: "client_destination_traffic_daily",
    sourceKey: "day_msk_key",
    sourceTime: "day_start_utc",
    table: "client_destination_traffic_weekly",
    keyColumn: "week_msk_key",
    timeColumn: "week_start_utc",
    granularity: "week",
  },
  month: {
    sourceTable: "client_destination_traffic_daily",
    sourceKey: "day_msk_key",
    sourceTime: "day_start_utc",
    table: "client_destination_traffic_monthly",
    keyColumn: "month_msk_key",
    timeColumn: "month_start_utc",
    granularity: "month",
  },
};

function rollupTotalTrafficPeriod(db, period, startUtc, endUtc, now) {
  const meta = trafficPeriodMeta[period];
  if (!meta) return;
  const sourceRows = db.prepare(`
    select * from client_traffic_daily
     where day_start_utc >= ?
       and day_start_utc < ?
  `).all(startUtc, endUtc);
  const grouped = new Map();
  for (const row of sourceRows) {
    const windowStart = bucketStartUtc(row.day_start_utc, meta.granularity);
    const windowKey = toMskKey(windowStart, meta.granularity);
    addToGroup(grouped, [windowKey, row.client_key, row.channel, row.route, row.confidence, row.traffic_class].join("|"), {
      windowKey,
      windowStart,
      client_key: row.client_key,
      client_label: row.client_label,
      channel: row.channel,
      route: row.route,
      confidence: row.confidence,
      traffic_class: row.traffic_class,
    }, row);
  }
  const insert = db.prepare(`
    insert into ${meta.table}(${meta.keyColumn}, ${meta.timeColumn}, client_key, client_label, channel, route,
      confidence, traffic_class, bytes, via_vps_bytes, direct_bytes, unknown_bytes, observed_bytes,
      attributed_bytes, flows, clients, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of grouped.values()) {
    insert.run(row.windowKey, row.windowStart, row.client_key, row.client_label, row.channel, row.route, row.confidence, row.traffic_class, number(row.bytes), number(row.via_vps_bytes), number(row.direct_bytes), number(row.unknown_bytes), number(row.observed_bytes), number(row.attributed_bytes), number(row.flows), 1, now);
  }
}

function rollupDestinationTraffic(db, period, startUtc, endUtc, now) {
  const meta = destinationRollupMeta[period];
  if (!meta) return;
  const sourceRows = db.prepare(`
    select * from ${meta.sourceTable}
     where ${meta.sourceTime} >= ?
       and ${meta.sourceTime} < ?
  `).iterate(startUtc, endUtc);
  const grouped = new Map();
  for (const row of sourceRows) {
    const windowStart = bucketStartUtc(row[meta.sourceTime], meta.granularity);
    const windowKey = toMskKey(windowStart, meta.granularity);
    addToGroup(grouped, [windowKey, row.client_key, row.channel, row.route, row.confidence, row.traffic_class, row.destination_key].join("|"), {
      windowKey,
      windowStart,
      client_key: row.client_key,
      client_label: row.client_label,
      channel: row.channel,
      route: row.route,
      confidence: row.confidence,
      traffic_class: row.traffic_class,
      destination_key: row.destination_key,
    }, row);
  }
  const insert = db.prepare(`
    insert into ${meta.table}(${meta.keyColumn}, ${meta.timeColumn}, client_key, client_label, channel, route,
      confidence, traffic_class, destination_key, bytes, via_vps_bytes, direct_bytes, unknown_bytes, observed_bytes,
      attributed_bytes, flows, clients, updated_at_utc, app_evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of grouped.values()) {
    insert.run(row.windowKey, row.windowStart, row.client_key, row.client_label, row.channel, row.route, row.confidence, row.traffic_class, row.destination_key, number(row.bytes), number(row.via_vps_bytes), number(row.direct_bytes), number(row.unknown_bytes), number(row.observed_bytes), number(row.attributed_bytes), number(row.flows), 1, now, row.app_parts ? json(row.app_parts) : "");
  }
}

function rebuildTrafficAggregates(db, facts, now, dirtyStartUtc, dirtyEndUtc = now, sourceVersion = "", reused = new Set()) {
  const dirty5Start = bucketStartUtc(dirtyStartUtc, "5min");
  const dirtyHourStart = bucketStartUtc(dirtyStartUtc, "hour");
  const dirtyHourEnd = bucketRangeEndUtc(dirtyEndUtc, "hour");
  const dirtyDayStart = bucketStartUtc(dirtyStartUtc, "day");
  const dirtyDayEnd = bucketRangeEndUtc(dirtyEndUtc, "day");
  const dirtyWeekStart = bucketStartUtc(dirtyStartUtc, "week");
  const dirtyWeekEnd = bucketRangeEndUtc(dirtyEndUtc, "week");
  const dirtyMonthStart = bucketStartUtc(dirtyStartUtc, "month");
  const dirtyMonthEnd = bucketRangeEndUtc(dirtyEndUtc, "month");
  const preserved = JSON.stringify([...reused]);
  for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
    db.prepare(`delete from ${table} where bucket_start_utc >= ? and bucket_start_utc < ?
      and bucket_start_utc not in (select value from json_each(?))`).run(dirty5Start, dirtyEndUtc, preserved);
  }
  db.prepare("delete from client_traffic_hourly where hour_start_utc >= ? and hour_start_utc < ?").run(dirtyHourStart, dirtyHourEnd);
  db.prepare("delete from client_destination_traffic_hourly where hour_start_utc >= ? and hour_start_utc < ?").run(dirtyHourStart, dirtyHourEnd);
  db.prepare("delete from client_traffic_daily where day_start_utc >= ? and day_start_utc < ?").run(dirtyDayStart, dirtyDayEnd);
  db.prepare("delete from client_destination_traffic_daily where day_start_utc >= ? and day_start_utc < ?").run(dirtyDayStart, dirtyDayEnd);
  db.prepare("delete from client_traffic_weekly where week_start_utc >= ? and week_start_utc < ?").run(dirtyWeekStart, dirtyWeekEnd);
  db.prepare("delete from client_destination_traffic_weekly where week_start_utc >= ? and week_start_utc < ?").run(dirtyWeekStart, dirtyWeekEnd);
  db.prepare("delete from client_traffic_monthly where month_start_utc >= ? and month_start_utc < ?").run(dirtyMonthStart, dirtyMonthEnd);
  db.prepare("delete from client_destination_traffic_monthly where month_start_utc >= ? and month_start_utc < ?").run(dirtyMonthStart, dirtyMonthEnd);

  const insertTotal5 = db.prepare(`
    insert into client_traffic_5min(bucket_start_utc, bucket_msk_key, client_key, client_label, channel, route,
      confidence, traffic_class, bytes, via_vps_bytes, direct_bytes, unknown_bytes, flows,
      connections, observed_bytes, attributed_bytes, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertDetail5 = db.prepare(`
    insert into client_destination_traffic_5min(bucket_start_utc, bucket_msk_key, client_key, client_label, channel, route,
      confidence, traffic_class, destination_key, bytes, via_vps_bytes, direct_bytes, unknown_bytes, flows,
      connections, observed_bytes, attributed_bytes, updated_at_utc, app_evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const totalBuckets = new Map();
  const detailBuckets = new Map();
  const routerTotals = facts.length ? [] : db.prepare(`
    select *
      from router_traffic_rollups
     where kind = 'total'
       and layer = '5min'
       and window_start_utc >= ?
       and window_start_utc < ?
  `).all(dirty5Start, dirtyEndUtc);
  const useRouterTotals = routerTotals.length > 0 && facts.length === 0;

  if (useRouterTotals) {
    for (const row of routerTotals) {
      const bucket = bucketStartUtc(row.window_start_utc, "5min");
      const route = routeFromAggregate(row);
      const totalKey = [bucket, row.client_key, row.channel, route, "exact", row.traffic_class].join("|");
      addToGroup(totalBuckets, totalKey, {
        bucket_start_utc: bucket,
        bucket_msk_key: toMskKey(bucket, "5min"),
        client_key: row.client_key,
        client_label: row.client_label,
        channel: row.channel,
        route,
        confidence: "exact",
        traffic_class: row.traffic_class,
        observed_bytes: 0,
        attributed_bytes: 0,
      }, {
        ...row,
        total_bytes: number(row.bytes),
        confidence: "exact",
        observed_bytes: number(row.bytes),
        attributed_bytes: number(row.bytes),
      });
    }
  }

  for (const row of facts) {
    const bucket = bucketStartUtc(row.collected_at, "5min");
    if (reused.has(bucket)) {
      row.raw = undefined;
      continue;
    }
    // The route belongs to the SQLite primary key. Canonicalize it before
    // grouping so different source labels with the same split share one row.
    const route = routeFromAggregate(row);
    if (!useRouterTotals && row.measurement_role !== 'detail') {
      const totalKey = [bucket, row.client_key, row.channel, route, row.confidence, row.traffic_class].join("|");
      addToGroup(totalBuckets, totalKey, {
        bucket_start_utc: bucket,
        bucket_msk_key: toMskKey(bucket, "5min"),
        client_key: row.client_key,
        client_label: row.client_label,
        channel: row.channel,
        route,
        confidence: row.confidence,
        traffic_class: row.traffic_class,
        observed_bytes: 0,
        attributed_bytes: 0,
      }, row);
    }
    const destination = text(row.destination_key || "", "");
    if (destination) {
      const detailKey = [bucket, row.client_key, row.channel, route, row.confidence, row.traffic_class, destination].join("|");
      addToGroup(detailBuckets, detailKey, {
        bucket_start_utc: bucket,
        bucket_msk_key: toMskKey(bucket, "5min"),
        client_key: row.client_key,
        client_label: row.client_label,
        channel: row.channel,
        route,
        confidence: row.confidence,
        traffic_class: row.traffic_class,
        destination_key: destination,
        observed_bytes: 0,
        attributed_bytes: 0,
      }, row);
    }
    // Only the projected routing fields are used by the lane pass below.
    // The writer owns these facts and has already reduced app evidence.
    row.raw = undefined;
  }
  for (const row of totalBuckets.values()) {
    insertTotal5.run(row.bucket_start_utc, row.bucket_msk_key, row.client_key, row.client_label, row.channel, row.route, row.confidence, row.traffic_class, row.bytes, row.via_vps_bytes, row.direct_bytes, row.unknown_bytes, row.flows, row.connections, row.observed_bytes, row.attributed_bytes, now);
  }
  for (const row of detailBuckets.values()) {
    insertDetail5.run(row.bucket_start_utc, row.bucket_msk_key, row.client_key, row.client_label, row.channel, row.route, row.confidence, row.traffic_class, row.destination_key, row.bytes, row.via_vps_bytes, row.direct_bytes, row.unknown_bytes, row.flows, row.connections, row.observed_bytes, row.attributed_bytes, now, row.app_parts ? json(row.app_parts) : "");
  }

  totalBuckets.clear();
  detailBuckets.clear();

  const insertTotalHour = db.prepare(`
    insert into client_traffic_hourly(hour_msk_key, hour_start_utc, client_key, client_label, channel, route,
      confidence, traffic_class, bytes, via_vps_bytes, direct_bytes, unknown_bytes, observed_bytes,
      attributed_bytes, flows, clients, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const hourly = db.prepare(`
    select substr(bucket_msk_key, 1, 13) as hour_msk_key,
           min(bucket_start_utc) as hour_start_utc,
           client_key, max(client_label) as client_label, channel, route, confidence, traffic_class,
           sum(bytes) as bytes, sum(via_vps_bytes) as via_vps_bytes, sum(direct_bytes) as direct_bytes,
           sum(unknown_bytes) as unknown_bytes, sum(observed_bytes) as observed_bytes,
           sum(attributed_bytes) as attributed_bytes, sum(flows) as flows,
           count(distinct client_key) as clients
      from client_traffic_5min
     where bucket_start_utc >= ?
       and bucket_start_utc < ?
     group by hour_msk_key, client_key, channel, route, confidence, traffic_class
  `).all(dirtyHourStart, dirtyHourEnd);
  for (const row of hourly) {
    insertTotalHour.run(row.hour_msk_key, bucketStartUtc(row.hour_start_utc, "hour"), row.client_key, row.client_label, row.channel, row.route, row.confidence, row.traffic_class, number(row.bytes), number(row.via_vps_bytes), number(row.direct_bytes), number(row.unknown_bytes), number(row.observed_bytes), number(row.attributed_bytes), number(row.flows), number(row.clients), now);
  }

  rollupDestinationTraffic(db, "hour", dirtyHourStart, dirtyHourEnd, now);

  const insertTotalDay = db.prepare(`
    insert into client_traffic_daily(day_msk_key, day_start_utc, client_key, client_label, channel, route,
      confidence, traffic_class, bytes, via_vps_bytes, direct_bytes, unknown_bytes, observed_bytes,
      attributed_bytes, flows, clients, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const daily = db.prepare(`
    select substr(hour_msk_key, 1, 10) as day_msk_key,
           min(hour_start_utc) as day_start_utc,
           client_key, max(client_label) as client_label, channel, route, confidence, traffic_class,
           sum(bytes) as bytes, sum(via_vps_bytes) as via_vps_bytes, sum(direct_bytes) as direct_bytes,
           sum(unknown_bytes) as unknown_bytes, sum(observed_bytes) as observed_bytes,
           sum(attributed_bytes) as attributed_bytes, sum(flows) as flows,
           count(distinct client_key) as clients
      from client_traffic_hourly
     where hour_start_utc >= ?
       and hour_start_utc < ?
     group by day_msk_key, client_key, channel, route, confidence, traffic_class
  `).all(dirtyDayStart, dirtyDayEnd);
  for (const row of daily) {
    insertTotalDay.run(row.day_msk_key, bucketStartUtc(row.day_start_utc, "day"), row.client_key, row.client_label, row.channel, row.route, row.confidence, row.traffic_class, number(row.bytes), number(row.via_vps_bytes), number(row.direct_bytes), number(row.unknown_bytes), number(row.observed_bytes), number(row.attributed_bytes), number(row.flows), number(row.clients), now);
  }

  rollupDestinationTraffic(db, "day", dirtyDayStart, dirtyDayEnd, now);
  rollupTotalTrafficPeriod(db, "week", dirtyWeekStart, dirtyWeekEnd, now);
  rollupDestinationTraffic(db, "week", dirtyWeekStart, dirtyWeekEnd, now);
  rollupTotalTrafficPeriod(db, "month", dirtyMonthStart, dirtyMonthEnd, now);
  rollupDestinationTraffic(db, "month", dirtyMonthStart, dirtyMonthEnd, now);
  rebuildClientTrafficLaneReadModels(db, {
    dirtyStartUtc,
    dirtyEndUtc,
    updatedAt: now,
    sourceVersion,
    facts,
  });
}

function* dnsRowsForAggregateRange(db, dirtyStartUtc, dirtyEndUtc) {
  // Keep the original insertion order without sorting wide JSON rows.
  // Parse offsets and legacy fields only in the noncanonical index range.
  function rowsFrom(table) {
    if (table === "normalized_dns") return db.prepare(`
      select rowid, *, ${DNS_TIME} as aggregate_time from normalized_dns where rowid in (
        select rowid from normalized_dns where ${DNS_RANGE_TIME} >= ? and ${DNS_RANGE_TIME} < ?
        union all
        select rowid from normalized_dns where ${DNS_RANGE_TIME} = '' and ${DNS_TIME} >= ? and ${DNS_TIME} < ?
      ) order by rowid asc
    `).iterate(dirtyStartUtc, dirtyEndUtc, dirtyStartUtc, dirtyEndUtc);
    return db.prepare(`
      select rowid, *, ${DNS_TIME} as aggregate_time from dns_query_log
       where ${DNS_TIME} >= ? and ${DNS_TIME} < ? order by rowid asc
    `).iterate(dirtyStartUtc, dirtyEndUtc);
  }
  // Only deduplicate repeated window reports, never independent queries.
  const seen = new Set();
  for (const table of ["normalized_dns", "dns_query_log"]) {
    let found = false;
    for (const row of rowsFrom(table)) {
      found = true;
      const raw = row.raw_json || row.evidence_json;
      const query = parseJson(raw, {});
      if (query?.ts_confidence === "window" && query.ts && query.client_ip && query.domain &&
          query.window_from && query.window_to) {
        if (seen.has(raw)) continue;
        seen.add(raw);
      }
      yield row;
    }
    if (found) return;
  }
}

function rebuildDnsAggregates(db, now, dirtyStartUtc, dirtyEndUtc = now, catalogMatch = buildCatalogMatcher(db)) {
  const dirty5Start = bucketStartUtc(dirtyStartUtc, "5min");
  const dirtyHourStart = bucketStartUtc(dirtyStartUtc, "hour");
  const dirtyHourEnd = bucketRangeEndUtc(dirtyEndUtc, "hour");
  const dirtyDayStart = bucketStartUtc(dirtyStartUtc, "day");
  const dirtyDayEnd = bucketRangeEndUtc(dirtyEndUtc, "day");
  const dirtyWeekStart = bucketStartUtc(dirtyStartUtc, "week");
  const dirtyWeekEnd = bucketRangeEndUtc(dirtyEndUtc, "week");
  const dirtyMonthStart = bucketStartUtc(dirtyStartUtc, "month");
  const dirtyMonthEnd = bucketRangeEndUtc(dirtyEndUtc, "month");
  db.prepare("delete from dns_log_5min where bucket_start_utc >= ? and bucket_start_utc < ?").run(dirty5Start, dirtyEndUtc);
  db.prepare("delete from dns_log_hourly where hour_start_utc >= ? and hour_start_utc < ?").run(dirtyHourStart, dirtyHourEnd);
  db.prepare("delete from dns_log_daily where day_start_utc >= ? and day_start_utc < ?").run(dirtyDayStart, dirtyDayEnd);
  db.prepare("delete from dns_log_weekly where week_start_utc >= ? and week_start_utc < ?").run(dirtyWeekStart, dirtyWeekEnd);
  db.prepare("delete from dns_log_monthly where month_start_utc >= ? and month_start_utc < ?").run(dirtyMonthStart, dirtyMonthEnd);
  const rows = dnsRowsForAggregateRange(db, dirty5Start, dirtyEndUtc);
  const registry = loadDeviceAttributions();
  const networkHints = buildInventoryNetworkHints(db, registry);
  const grouped = new Map();
  for (const row of rows) {
    const bucket = bucketStartUtc(row.aggregate_time, "5min");
    const match = catalogMatchFor(row.domain, catalogMatch);
    const catalogStatusValue = text(row.catalog_status) || catalogStatus(match);
    const route = text(row.route) || routeForDns(match, row);
    const raw = parseJson(row.raw_json, {});
    const clientIp = text(row.client_ip || row.ip || raw.client_ip || raw.ip || "");
    const rawClient = text(row.client || "");
    const rawDeviceKey = text(row.device_key || identityKey(row, row.raw_json ? raw : undefined));
    const resolved = resolveOperatorClient({
      ...row,
      raw,
      client_key: raw.client_key || rawDeviceKey || rawClient || clientIp,
      client_label: raw.client_label || rawClient || rawDeviceKey || clientIp,
      device_key: rawDeviceKey,
      device_id: raw.device_id || row.device_id || "",
      client_ip: clientIp,
      ip: clientIp,
      source_ip: raw.source_ip || clientIp,
      mac: raw.mac || raw.mac_address || "",
    }, registry, networkHints);
    const clientKey = resolved?.registered
      ? text(resolved.client_key)
      : rawClient.toLowerCase().startsWith("unattributed") && clientIp ? clientIp : text(rawClient || clientIp || rawDeviceKey);
    const key = [bucket, clientKey, clientIp, row.domain || "", row.qtype || "", catalogStatusValue, route].join("|");
    const current = grouped.get(key) || {
      bucket_start_utc: bucket,
      bucket_msk_key: toMskKey(bucket, "5min"),
      client_key: clientKey,
      client_ip: clientIp,
      domain: text(row.domain),
      qtype: text(row.qtype),
      catalog_status: catalogStatusValue,
      route,
      confidence: confidence(row.confidence, "dns-interest"),
      query_count: 0,
    };
    current.query_count += number(row.count || 1);
    grouped.set(key, current);
  }
  const insert = db.prepare(`
    insert into dns_log_5min(bucket_start_utc, bucket_msk_key, client_key, client_ip, domain, qtype, catalog_status,
      route, confidence, query_count, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(bucket_start_utc, client_key, client_ip, domain, qtype, catalog_status, route)
    do update set
      bucket_msk_key = excluded.bucket_msk_key,
      confidence = excluded.confidence,
      query_count = excluded.query_count,
      updated_at_utc = excluded.updated_at_utc
  `);
  for (const row of grouped.values()) {
    insert.run(row.bucket_start_utc, row.bucket_msk_key, row.client_key, row.client_ip, row.domain, row.qtype, row.catalog_status, row.route, row.confidence, row.query_count, now);
  }
  rollupDnsLayer(db, "hour", dirtyHourStart, dirtyHourEnd, now);
  rollupDnsLayer(db, "day", dirtyDayStart, dirtyDayEnd, now);
  rollupDnsLayer(db, "week", dirtyWeekStart, dirtyWeekEnd, now);
  rollupDnsLayer(db, "month", dirtyMonthStart, dirtyMonthEnd, now);
}

const dnsRollupMeta = {
  hour: { sourceTable: "dns_log_5min", sourceTime: "bucket_start_utc", table: "dns_log_hourly", keyColumn: "hour_msk_key", timeColumn: "hour_start_utc", granularity: "hour" },
  day: { sourceTable: "dns_log_hourly", sourceTime: "hour_start_utc", table: "dns_log_daily", keyColumn: "day_msk_key", timeColumn: "day_start_utc", granularity: "day" },
  week: { sourceTable: "dns_log_daily", sourceTime: "day_start_utc", table: "dns_log_weekly", keyColumn: "week_msk_key", timeColumn: "week_start_utc", granularity: "week" },
  month: { sourceTable: "dns_log_daily", sourceTime: "day_start_utc", table: "dns_log_monthly", keyColumn: "month_msk_key", timeColumn: "month_start_utc", granularity: "month" },
};

function rollupDnsLayer(db, period, startUtc, endUtc, now) {
  const meta = dnsRollupMeta[period];
  if (!meta) return;
  const rows = db.prepare(`
    select * from ${meta.sourceTable}
     where ${meta.sourceTime} >= ?
       and ${meta.sourceTime} < ?
  `).iterate(startUtc, endUtc);
  const grouped = new Map();
  for (const row of rows) {
    const windowStart = bucketStartUtc(row[meta.sourceTime], meta.granularity);
    const windowKey = toMskKey(windowStart, meta.granularity);
    const key = [windowKey, row.client_key, row.client_ip, row.domain, row.qtype, row.catalog_status, row.route, row.confidence].join("|");
    const current = grouped.get(key) || {
      windowKey,
      windowStart,
      client_key: row.client_key,
      client_ip: row.client_ip,
      domain: row.domain,
      qtype: row.qtype,
      catalog_status: row.catalog_status,
      route: row.route,
      confidence: row.confidence,
      query_count: 0,
    };
    current.query_count += number(row.query_count);
    grouped.set(key, current);
  }
  const insert = db.prepare(`
    insert into ${meta.table}(${meta.keyColumn}, ${meta.timeColumn}, client_key, client_ip, domain, qtype,
      catalog_status, route, confidence, query_count, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(${meta.keyColumn}, client_key, client_ip, domain, qtype, catalog_status, route)
    do update set
      ${meta.timeColumn} = excluded.${meta.timeColumn},
      confidence = excluded.confidence,
      query_count = excluded.query_count,
      updated_at_utc = excluded.updated_at_utc
  `);
  for (const row of grouped.values()) {
    insert.run(row.windowKey, row.windowStart, row.client_key, row.client_ip, row.domain, row.qtype, row.catalog_status, row.route, row.confidence, row.query_count, now);
  }
}

function factsForWindow(facts, window, now) {
  const bounds = mskWindowBounds(window, now);
  const start = Date.parse(bounds.startUtc);
  const end = Date.parse(bounds.endUtc);
  return facts.filter((row) => {
    const ts = Date.parse(row.collected_at || row.last_seen || "");
    return Number.isFinite(ts) && ts >= start && ts <= end;
  });
}

function totalsForFacts(facts) {
  return facts.reduce((acc, row) => {
    acc.observedBytes += number(row.bytes);
    acc.viaVpsBytes += number(row.via_vps_bytes);
    acc.directBytes += number(row.direct_bytes);
    acc.unknownBytes += number(row.unknown_bytes);
    return acc;
  }, { observedBytes: 0, viaVpsBytes: 0, directBytes: 0, unknownBytes: 0 });
}

function trafficTodayFromSummarySnapshots(db, now) {
  const today = toMskKey(now, "day");
  const rows = db.prepare("select collected_at, payload_json from snapshots where type = 'traffic_summary' order by collected_at asc").iterate();
  const points = new Map();
  for (const row of rows) {
    if (toMskKey(row.collected_at, "day") !== today) continue;
    const totals = parseJson(row.payload_json, {})?.totals;
    if (!totals) continue;
    const totalBytes = number(totals.client_observed_bytes);
    let viaVpsBytes = number(totals.via_vps_bytes);
    let directBytes = number(totals.direct_bytes);
    if (viaVpsBytes + directBytes > totalBytes) { viaVpsBytes = 0; directBytes = 0; }
    const hour = `${toMskKey(row.collected_at, "hour").slice(-2)}:00`;
    points.set(hour, { hour, totalBytes, viaVpsBytes, directBytes,
      unknownBytes: totalBytes - viaVpsBytes - directBytes,
      observedAt: row.collected_at, measurement: "cumulative_day_counter" });
  }
  return [...points.values()];
}

function isoPlusMs(iso, ms) {
  return new Date(Date.parse(iso) + ms).toISOString();
}

function maxIso(...values) {
  return values.filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || "";
}

function windowAggregateSegments(window, now) {
  const bounds = mskWindowBounds(window, now);
  const todayStart = mskWindowBounds("today", now).startUtc;
  const freshHours = Math.max(1, number(process.env.GHOSTROUTE_PREPARED_FINE_HOURS || 2));
  const freshStart = maxIso(todayStart, bucketStartUtc(isoMinusHours(now, freshHours), "hour"));
  const endExclusive = isoPlusMs(bounds.endUtc, 1);
  const segments = [];
  const dailyStart = bounds.startUtc;
  if (window !== "today" && Date.parse(dailyStart) < Date.parse(todayStart)) {
    segments.push({ layer: "daily", start: dailyStart, end: todayStart });
  }
  const hourlyStart = maxIso(bounds.startUtc, todayStart);
  if (Date.parse(hourlyStart) < Date.parse(freshStart)) {
    segments.push({ layer: "hourly", start: hourlyStart, end: freshStart });
  }
  if (Date.parse(freshStart) < Date.parse(endExclusive)) {
    segments.push({ layer: "5min", start: freshStart, end: endExclusive });
  }
  return segments;
}

function aggregateLayerMeta(layer, detail = false) {
  const prefix = detail ? "client_destination_traffic" : "client_traffic";
  if (layer === "monthly") return { table: `${prefix}_monthly`, timeColumn: "month_start_utc" };
  if (layer === "weekly") return { table: `${prefix}_weekly`, timeColumn: "week_start_utc" };
  if (layer === "daily") return { table: `${prefix}_daily`, timeColumn: "day_start_utc" };
  if (layer === "hourly") return { table: `${prefix}_hourly`, timeColumn: "hour_start_utc" };
  return { table: `${prefix}_5min`, timeColumn: "bucket_start_utc" };
}

function aggregateRowsFromLayer(db, layer, startUtc, endUtc, detail = false, byTime = false) {
  if (Date.parse(startUtc) >= Date.parse(endUtc)) return [];
  const { table, timeColumn } = aggregateLayerMeta(layer, detail);
  return db.prepare(`
    select client_key,
           max(client_label) as client_label,
           channel,
           route,
           confidence,
           traffic_class,
           ${detail ? "destination_key, json_group_array(json(app_evidence_json)) filter (where app_evidence_json <> '') as app_groups" : "'' as destination_key"},
           sum(bytes) as bytes,
           sum(bytes) as total_bytes,
           sum(via_vps_bytes) as via_vps_bytes,
           sum(direct_bytes) as direct_bytes,
           sum(unknown_bytes) as unknown_bytes,
           sum(flows) as flows,
           ${layer === "5min" ? "sum(connections)" : "0"} as connections,
           sum(observed_bytes) as observed_bytes,
           sum(attributed_bytes) as attributed_bytes,
           ${byTime ? timeColumn : `max(${timeColumn})`} as collected_at,
           ${byTime ? timeColumn : `max(${timeColumn})`} as last_seen,
           ${detail ? "case when sum(attributed_bytes) <= 0 or destination_key = '' or destination_key = 'unknown destination' then 1 else 0 end" : "1"} as accounting_bucket,
           '${layer}' as aggregate_layer,
           '${detail ? "detail" : "volume"}' as measurement_role
      from ${table}
     where ${timeColumn} >= ?
       and ${timeColumn} < ?
     group by client_key, channel, route, confidence, traffic_class${detail ? ", destination_key" : ""}${byTime ? `, ${timeColumn}` : ""}
  `).iterate(startUtc, endUtc);
}

function aggregateRowsForWindow(db, window, now, todayVolume) {
  const segments = windowAggregateSegments(window, now);
  function* rows() {
    for (const segment of segments) {
      yield* aggregateRowsFromLayer(db, segment.layer, segment.start, segment.end, true);
    }
    for (const segment of segments) {
      if (segment.layer === "daily") yield* retainedVolumeRows(db, segment.start, segment.end);
    }
    yield* todayVolume;
  }
  return groupRows(
    rows(),
    (row) => [row.client_key, row.channel, row.route, row.confidence, row.traffic_class, row.destination_key, row.measurement_role,
      Boolean(row.covered_by_counter)].join("|"),
    (row) => ({
      client_key: row.client_key,
      client_label: row.client_label,
      channel: row.channel,
      route: row.route,
      confidence: row.confidence,
      traffic_class: row.traffic_class,
      destination_key: row.destination_key,
      accounting_bucket: Boolean(row.accounting_bucket),
      measurement_role: row.measurement_role,
      covered_by_counter: Boolean(row.covered_by_counter),
      collected_at: row.collected_at,
      last_seen: row.last_seen,
    })
  );
}

function latestAuthoritativeTotals(db, window, now) {
  if (window !== "today") return null;
  const today = toMskKey(now, "day");
  const rows = db
    .prepare("select collected_at, payload_json from snapshots where type in ('traffic_summary','traffic') order by collected_at desc limit 50")
    .iterate();
  for (const row of rows) {
    if (toMskKey(row.collected_at, "day") !== today) continue;
    const payload = parseJson(row.payload_json, {});
    const totals = payload.totals || {};
    if (!totals.client_observed_bytes && !totals.via_vps_bytes && !totals.direct_bytes) continue;
    return {
      observedBytes: number(totals.client_observed_bytes),
      viaVpsBytes: number(totals.via_vps_bytes),
      directBytes: number(totals.direct_bytes),
      unknownBytes: hasNumber(totals.unknown_bytes)
        ? number(totals.unknown_bytes)
        : number(totals.client_observed_bytes) - number(totals.via_vps_bytes) - number(totals.direct_bytes),
      periodLabel: trafficPeriodLabelForPayload(payload, window),
      windowLabel: trafficWindowLabelForPayload(payload, window),
    };
  }
  return null;
}

function trafficPeriodLabelForPayload(payload, window) {
  return text(payload?.period_label || payload?.source?.period || payload?.period || window, window);
}

function trafficWindowLabelForPayload(payload, window) {
  return text(payload?.window_label || payload?.traffic_window || payload?.source?.window || "", window);
}

function groupRows(rows, keyFor, seedFor) {
  const grouped = new Map();
  for (const row of rows) addToGroup(grouped, keyFor(row), seedFor(row), row);
  return Array.from(grouped.values()).map((row) => ({ ...row, route: routeFromAggregate(row) }));
}

function preparedRowsForWindow(rows, trafficClass = "client") {
  return rows.filter((row) => {
    if (!trafficClass || trafficClass === "all") return !row.covered_by_counter;
    if (trafficClass === "primary_client") return ["client", "personal_cloud"].includes(row.traffic_class);
    if (row.traffic_class === trafficClass) return true;
    return trafficClass === "client" && row.accounting_bucket && row.traffic_class === "client";
  });
}

function topClientAnalyticsFromRows(rows, limit = 5) {
  const total = rows.reduce((sum, row) => sum + aggregateTotalBytes(row), 0) || 1;
  return rows
    .filter((row) => aggregateTotalBytes(row) > 0)
    .sort((a, b) => aggregateTotalBytes(b) - aggregateTotalBytes(a))
    .slice(0, limit)
    .map((row, idx) => {
      const rowTotal = aggregateTotalBytes(row);
      return {
        rank: idx + 1,
        key: row.client_key || row.id || row.label || "",
        label: row.label || row.client_label || row.client_key || "Unknown client",
        channel: row.channel || "Unknown",
        bytes: rowTotal,
        totalBytes: rowTotal,
        total_bytes: rowTotal,
        viaVpsBytes: number(row.via_vps_bytes),
        directBytes: number(row.direct_bytes),
        unknownBytes: number(row.unknown_bytes),
        sharePct: Math.round((rowTotal / total) * 100),
        route: routeFromAggregate(row),
        status: "OK",
      };
    });
}

function clientChannelKey(row) {
  return [row.client_key, row.channel || "Unknown"].join("|");
}

function clientChannelObservedRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.measurement_role === "detail") continue;
    const key = clientChannelKey(row);
    const current = groups.get(key) || {
      id: `${row.client_key}:${row.channel || "Unknown"}`,
      device_id: row.client_key,
      client_key: row.client_key,
      client_label: row.client_label,
      label: row.client_label,
      channel: row.channel || "Unknown",
      confidence: row.confidence,
      last_seen: row.last_seen || row.collected_at,
      traffic_window_active: true,
      traffic_collected_at: row.last_seen || row.collected_at,
      bytes: 0,
      via_vps_bytes: 0,
      direct_bytes: 0,
      unknown_bytes: 0,
      flows: 0,
      connections: 0,
    };
    current.bytes += aggregateTotalBytes(row);
    current.via_vps_bytes += number(row.via_vps_bytes);
    current.direct_bytes += number(row.direct_bytes);
    current.unknown_bytes += number(row.unknown_bytes);
    current.flows += number(row.flows || 1);
    current.connections += number(row.connections);
    if (Date.parse(row.last_seen || row.collected_at || "") > Date.parse(current.last_seen || "")) {
      current.last_seen = row.last_seen || row.collected_at;
      current.traffic_collected_at = row.last_seen || row.collected_at;
    }
    groups.set(key, current);
  }
  return Array.from(groups.values()).filter((row) => row.bytes > 0)
    .map((row) => ({ ...row, total_bytes: row.bytes, route: routeFromAggregate(row), accounting_bucket: true }));
}

export function deviceCounterRowsForWindow(db, window, now, registry = loadDeviceAttributions()) {
  const bounds = mskWindowBounds(window, now);
  const start = Date.parse(bounds.startUtc), end = Date.parse(bounds.endUtc);
  // Keep the indexed range scan. A stored local clock can be on a different
  // calendar day than UTC, so compare instants inside the padded range.
  const day = 86400000;
  const rows = db.prepare(`
    select rowid, snapshot_id, snapshot_type, collected_at, device_id, label, ip, hostname, mac, route, confidence,
           total_bytes, via_vps_bytes, direct_bytes, raw_json, channel
      from normalized_devices
     where collected_at >= ?
       and collected_at < ?
       and snapshot_type = 'traffic_summary'
       and coalesce(total_bytes, 0) > 0
     order by collected_at asc, rowid asc
  `).all(new Date(start - day).toISOString(), new Date(end + day).toISOString());
  const networkHints = buildInventoryNetworkHints(db, registry);
  const grouped = new Map();
  const previousBySource = new Map();
  for (const row of rows.sort((a, b) => Date.parse(a.collected_at) - Date.parse(b.collected_at))) {
    const time = Date.parse(row.collected_at);
    if (!(time >= start && time < end)) continue;
    const raw = parseJson(row.raw_json, {});
    if (!isTrustedDeviceCounterSource(row, raw)) continue;
    // The ordered counter belongs to its source, independent of display ownership.
    const address = lanReportAddress({ ...row, raw });
    const source = address || text(row.device_id || row.ip || raw.device_key || raw.client_ip);
    if (!source) continue;
    const sourceKey = JSON.stringify([row.channel, source]);
    const previous = previousBySource.get(sourceKey);
    // traffic-summary already folds positive increments across router resets.
    // A lower day-to-date revision cannot establish a second baseline.
    if (previous && row.total_bytes < previous.total_bytes) continue;
    previousBySource.set(sourceKey, row);
    const resolved = resolveOperatorClient({
      ...row,
      raw,
      client_key: row.device_id || row.ip || raw.client_key || raw.device_key || "",
      client_label: row.label || raw.client_label || raw.label || "",
      device_key: row.device_id || raw.device_key || "",
      client_ip: row.ip || raw.client_ip || "",
      ip: row.ip || raw.ip || "",
      mac: row.mac || raw.mac || raw.mac_address || "",
    }, registry, networkHints);
    if (!resolved.registered && !address) continue;
    if (!resolved.registered) {
      resolved.client_key = address;
      resolved.client_label = "Unknown LAN device";
    }
    const key = JSON.stringify([resolved.client_key, sourceKey]);
    const list = grouped.get(key) || [];
    list.push({ ...row, previous, resolved });
    grouped.set(key, list);
  }
  const output = [];
  for (const list of grouped.values()) {
    const latest = list.at(-1);
    const intervals = [];
    const acc = { total_bytes: 0, via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: 0, flows: 0 };
    for (const sample of list) {
      const previous = sample.previous;
      const first = !previous;
      const deltaTotal = first ? number(sample.total_bytes) : Math.max(0, number(sample.total_bytes) - number(previous?.total_bytes));
      let deltaVps = first ? number(sample.via_vps_bytes) : Math.max(0, number(sample.via_vps_bytes) - number(previous?.via_vps_bytes));
      let deltaDirect = first ? number(sample.direct_bytes) : Math.max(0, number(sample.direct_bytes) - number(previous?.direct_bytes));
      if (deltaVps + deltaDirect > deltaTotal) {
        deltaVps = 0;
        deltaDirect = 0;
      }
      const deltaUnknown = Math.max(0, deltaTotal - deltaVps - deltaDirect);
      if (deltaTotal > 0 || deltaVps > 0 || deltaDirect > 0) {
        intervals.push({collected_at:sample.collected_at,bytes:deltaTotal,via_vps_bytes:deltaVps,direct_bytes:deltaDirect,unknown_bytes:deltaUnknown});
        acc.total_bytes += deltaTotal;
        acc.via_vps_bytes += deltaVps;
        acc.direct_bytes += deltaDirect;
        acc.unknown_bytes += deltaUnknown;
        acc.flows += 1;
      }
    }
    if (acc.total_bytes <= 0) continue;
    output.push({
      id: `device-counter:${window}:${latest.resolved.client_key}:${latest.device_id || latest.ip || latest.rowid}`,
      client_key: latest.resolved.client_key,
      client_label: latest.resolved.client_label,
      label: latest.resolved.client_label,
      channel: text(latest.channel || latest.resolved.channel, "Unknown"),
      volume_intervals: intervals,
      route: routeFromAggregate(acc),
      confidence: latest.confidence || "exact",
      traffic_class: "client",
      destination_key: "",
      accounting_bucket: true,
      accounting_source: "device_counter_delta",
      bytes: acc.total_bytes,
      total_bytes: acc.total_bytes,
      via_vps_bytes: acc.via_vps_bytes,
      direct_bytes: acc.direct_bytes,
      unknown_bytes: acc.unknown_bytes,
      observed_bytes: acc.total_bytes,
      attributed_bytes: 0,
      flows: acc.flows,
      connections: 0,
      collected_at: latest.collected_at,
      last_seen: latest.collected_at,
    });
  }
  return output;
}

function clientObservedRows(rows) {
  return groupRows(
    clientChannelObservedRows(rows),
    (row) => row.client_key,
    (row) => ({
      id: row.client_key,
      device_id: row.client_key,
      client_key: row.client_key,
      client_label: row.client_label,
      label: row.client_label,
      channel: row.channel,
      confidence: row.confidence,
      last_seen: row.last_seen || row.collected_at,
      traffic_window_active: true,
      traffic_collected_at: row.last_seen || row.collected_at,
    })
  );
}

function buildPreparedWindowPayload(db, window, facts, now, trafficClass, todayTimeline) {
  const bounds = mskWindowBounds(window, now);
  const registry = loadDeviceAttributions();
  const rows = preparedRowsForWindow(facts, trafficClass);
  const allRows = rows.filter((row) => aggregateTotalBytes(row) > 0);
  const primaryRows = preparedRowsForWindow(rows, "primary_client").filter((row) => aggregateTotalBytes(row) > 0);
  const operatorRows = allRows.filter((row) => isOperatorTrafficRow(row, registry));
  const clientRows = clientObservedRows(operatorRows).sort((a, b) => number(b.bytes) - number(a.bytes));
  const supportRows = allRows.filter((row) => !isOperatorTrafficRow(row, registry) && ["service_background", "unclassified"].includes(row.traffic_class));
  const modelRows = trafficClass === "client" || trafficClass === "personal_cloud"
    ? operatorRows
    : [...operatorRows, ...supportRows];
  const groupedFlowRows = groupRows(
    modelRows,
    (row) => [row.client_key || row.client_label || row.channel || "source", row.destination_key, row.channel, row.route, row.confidence, row.traffic_class, row.measurement_role].join("|"),
    (row) => ({
      id: `prepared:${window}:${row.client_key || row.client_label || row.channel || "source"}:${row.destination_key}:${row.route}:${row.traffic_class}`,
      client: row.client_label || row.channel || "",
      client_key: row.client_key || "",
      client_label: row.client_label || row.channel || "",
      channel: row.channel,
      destination: row.destination_key,
      destinationLabel: row.destination_key,
      ...(isIpLiteral(row.destination_key)
        ? { destination_ip: row.destination_key, dns_qname: "", sni: "" }
        : { dns_qname: Object.values(row.app_parts || {}).some(part => part.app.app_source === "connection_host")
          ? "" : row.destination_key, sni: "" }),
      route: row.route,
      confidence: row.confidence,
      trafficClass: row.traffic_class,
      traffic_class: row.traffic_class,
      accounting_bucket: row.accounting_bucket,
      measurement_role: row.measurement_role,
      last_seen: row.last_seen || row.collected_at,
      collected_at: row.collected_at,
    })
  ).sort((a, b) => number(b.bytes) - number(a.bytes));
  const flowRows = groupedFlowRows.slice(0, 250);
  const authoritative = latestAuthoritativeTotals(db, window, now);
  const clientTotals = totalsForFacts(clientRows);
  // Destination detail overlaps the volume buckets. An unscoped router
  // summary cannot supply a missing (or explicitly empty) traffic class.
  const volumeRows = trafficClass === "all" ? primaryRows : allRows;
  const factTotals = totalsForFacts(volumeRows.filter(row => row.measurement_role === "volume"));
  const measured = clientTotals.observedBytes > 0 ? clientTotals : factTotals;
  const accountingTotals = trafficClass === "all" && !measured.observedBytes ? authoritative : measured;
  const totals = {
    ...(accountingTotals || { observedBytes: 0, viaVpsBytes: 0, directBytes: 0, unknownBytes: 0 }),
    periodLabel: authoritative?.periodLabel || window,
    windowLabel: authoritative?.windowLabel || mskWindowLabel(window, bounds),
  };
  const dashboardRows = flowRows.map(({ measurement_role, app_parts, ...row }) => ({
    ...row,
    bytes: aggregateTotalBytes(row),
    total_bytes: aggregateTotalBytes(row),
    via_vps_bytes: number(row.via_vps_bytes),
    direct_bytes: number(row.direct_bytes),
    unknown_bytes: number(row.unknown_bytes),
    last_seen: row.last_seen || row.collected_at,
  }));
  const destinationRows = groupedFlowRows.filter(row => row.measurement_role === "detail").flatMap(splitAppEvidence).map((row) => ({
    ...row,
    bytes: aggregateTotalBytes(row),
    total_bytes: aggregateTotalBytes(row),
    via_vps_bytes: number(row.via_vps_bytes),
    direct_bytes: number(row.direct_bytes),
    unknown_bytes: number(row.unknown_bytes),
    last_seen: row.last_seen || row.collected_at,
  })).filter((row) => !row.accounting_bucket && isConcreteDestination(row.destination));
  const dashboardAnalytics = buildDashboardAnalyticsFromRows(groupedFlowRows.filter(row => row.measurement_role === "volume"), {
    now,
    period: window,
    vpsQuotaBytes: process.env.GHOSTROUTE_CONSOLE_VPS_QUOTA_BYTES,
    vpsQuotaGb: process.env.GHOSTROUTE_CONSOLE_VPS_QUOTA_GB,
    lteQuotaBytes: process.env.GHOSTROUTE_CONSOLE_LTE_QUOTA_BYTES,
    lteQuotaGb: process.env.GHOSTROUTE_CONSOLE_LTE_QUOTA_GB,
    resetDay: process.env.GHOSTROUTE_CONSOLE_BILLING_RESET_DAY,
  });
  if (window === "today" && (clientTotals.observedBytes > 0 || factTotals.observedBytes > 0 || trafficClass !== "all")) {
    const volumeTimeline = preparedRowsForWindow(todayTimeline, trafficClass).filter(row => clientTotals.observedBytes > 0
      ? isOperatorTrafficRow(row, registry)
      : trafficClass !== "all" || ["client", "personal_cloud"].includes(row.traffic_class));
    dashboardAnalytics.trafficToday = cumulativeClientTrafficToday(volumeTimeline, new Date(now));
  } else {
    const summaryTrafficToday = trafficClass === "all" && window === "today" ? trafficTodayFromSummarySnapshots(db, now) : [];
    if (summaryTrafficToday.length > 0) {
      dashboardAnalytics.trafficToday = { points: summaryTrafficToday,
        totalBytes: summaryTrafficToday[summaryTrafficToday.length - 1].totalBytes };
    }
  }
  dashboardAnalytics.topClients = topClientAnalyticsFromRows(clientRows);
  const channelClients = clientChannelObservedRows(operatorRows);
  dashboardAnalytics.channelClients = channelClients.map(row => ({ channel:row.channel,
    client:row.client_key,label:row.client_label,bytes:row.bytes,last_seen:row.last_seen }));
  dashboardAnalytics.channelTraffic = groupRows(channelClients,row=>row.channel,row=>({channel:row.channel}))
    .map(row=>({channel:row.channel,bytes:row.bytes})).sort((a,b)=>b.bytes-a.bytes);
  // Client counters and flow detail can cover different intervals. Do not
  // count the volume buckets again or distribute them over named sites.
  const detailBytes = modelRows.reduce((total, row) =>
    total + (row.measurement_role === "detail" ? aggregateTotalBytes(row) : 0), 0);
  const { detailCoverage, topDestinations, topAppFamilies } = preparedEvidenceRankings(destinationRows, detailBytes);
  dashboardAnalytics.trafficReconciliation = {
    summaryBytes: authoritative?.observedBytes ?? null,
    clientEvidenceBytes: clientTotals.observedBytes,
    destinationEvidenceBytes: detailBytes,
    comparison: "different_measurement_sources",
    summaryScope: "LAN route counters and profiled Home Reality ingress",
    evidenceScope: "Prepared client evidence; channel ingress may have different coverage",
    windowStartUtc: bounds.startUtc,
    observedAtUtc: now,
  };
  dashboardAnalytics.topDestinations = topDestinations;
  dashboardAnalytics.topAppFamilies = topAppFamilies;
  return {
    detailCoverage,
    generatedAt: now,
    prepared: true,
    window,
    trafficClass,
    windowStartUtc: bounds.startUtc,
    windowEndUtc: bounds.endUtc,
    totals,
    destinationAttributionCoverage: destinationAttributionCoverage(detailCoverage),
    devices: clientRows.map((row) => ({
      ...row,
      total_bytes: aggregateTotalBytes(row),
      bytes: aggregateTotalBytes(row),
      route: routeFromAggregate(row),
    })),
    flows: dashboardRows,
    dashboardAnalytics,
  };
}

function writePreparedWindow(db, kind, window, trafficClass, bounds, sourceVersion, computedAt, payload) {
  db.prepare(`
    insert into traffic_window_snapshots(kind, window, traffic_class, window_start_utc, window_end_utc,
      source_version, computed_at_utc, payload_json)
    values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(kind, window, traffic_class) do update set
      window_start_utc = excluded.window_start_utc,
      window_end_utc = excluded.window_end_utc,
      source_version = excluded.source_version,
      computed_at_utc = excluded.computed_at_utc,
      payload_json = excluded.payload_json
  `).run(kind, window, trafficClass, bounds.startUtc, bounds.endUtc, sourceVersion, computedAt, json(payload));
}

function writeAggregateState(db, model, windowKey, builtUntilUtc, sourceVersion, status = "ok", detail = {}) {
  db.prepare(`
    insert into aggregate_state(model, window_key, source_snapshot_id, built_until_utc, status, detail_json, updated_at_utc)
    values (?, ?, ?, ?, ?, ?, ?)
    on conflict(model, window_key) do update set
      source_snapshot_id = excluded.source_snapshot_id,
      built_until_utc = excluded.built_until_utc,
      status = excluded.status,
      detail_json = excluded.detail_json,
      updated_at_utc = excluded.updated_at_utc
  `).run(model, windowKey, sourceVersion, builtUntilUtc, status, json(detail), new Date().toISOString());
}

function tableStatsForRange(db, table, timeColumn, startUtc, endUtc) {
  try {
    return db.prepare(`
      select count(*) as rows, min(${timeColumn}) as min_ts, max(${timeColumn}) as max_ts
        from ${table}
       where ${timeColumn} >= ?
         and ${timeColumn} < ?
    `).get(startUtc, endUtc);
  } catch {
    return { rows: 0, min_ts: "", max_ts: "" };
  }
}

function sourceStatsForRange(db, startUtc, endUtc) {
  return {
    normalized_flows: tableStatsForRange(db, "normalized_flows", FLOW_TIME, startUtc, endUtc),
    flow_sessions: tableStatsForRange(db, "flow_sessions", SESSION_TIME, startUtc, endUtc),
    normalized_dns: tableStatsForRange(db, "normalized_dns", DNS_TIME, startUtc, endUtc),
    dns_query_log: tableStatsForRange(db, "dns_query_log", DNS_TIME, startUtc, endUtc),
  };
}

function earliestSourceTimestamp(db) {
  const candidates = [];
  for (const [table, column] of [
    ["normalized_flows", FLOW_TIME],
    ["flow_sessions", SESSION_TIME],
    ["normalized_dns", DNS_TIME],
    ["dns_query_log", DNS_TIME],
  ]) {
    try {
      const row = db.prepare(`select min(${column}) as min_ts from ${table}`).get();
      if (row?.min_ts) candidates.push(row.min_ts);
    } catch {
      // Table may not exist in partially initialized fixture DBs.
    }
  }
  return candidates.filter(Boolean).sort()[0] || "";
}

export function clearTrafficReadModels(db) {
  for (const table of TRAFFIC_READ_MODEL_TABLES) {
    db.prepare(`delete from ${table}`).run();
  }
  db.prepare("delete from aggregate_state where model like 'client_traffic_%' or model like 'client_destination_%' or model like 'dns_log_%' or model in ('dashboard', 'dns_counts', 'repair_aggregates')").run();
}

function sourceRowCount(stats, trafficOnly = false) {
  const trafficRows = number(stats.normalized_flows?.rows) + number(stats.flow_sessions?.rows);
  if (trafficOnly) return trafficRows;
  return trafficRows + number(stats.normalized_dns?.rows) + number(stats.dns_query_log?.rows);
}

function repairStatusForSource(stats, startUtc, endUtc) {
  if (sourceRowCount(stats) <= 0) return "missing_source";
  const minCandidates = [stats.normalized_flows?.min_ts, stats.flow_sessions?.min_ts, stats.normalized_dns?.min_ts, stats.dns_query_log?.min_ts].filter(Boolean).sort();
  const maxCandidates = [stats.normalized_flows?.max_ts, stats.flow_sessions?.max_ts, stats.normalized_dns?.max_ts, stats.dns_query_log?.max_ts].filter(Boolean).sort();
  const minTs = minCandidates[0] || "";
  const maxTs = maxCandidates.at(-1) || "";
  const warnMs = Math.max(1, number(process.env.GHOSTROUTE_REPAIR_GAP_WARN_HOURS || 6)) * 3600000;
  if ((minTs && Date.parse(minTs) - Date.parse(startUtc) > warnMs) || (maxTs && Date.parse(endUtc) - Date.parse(maxTs) > warnMs)) {
    return "partial";
  }
  return "ok";
}

function repairRangeKey(startUtc, endUtc) {
  return `${startUtc}..${endUtc}`;
}

// A full rebuild discards every layer, even outside the requested range.
// Check occupied buckets against the actual inputs, including holes between
// the first and last samples and coarse history that outlived finer layers.
function fullRepairPlan(db, status, facts, dnsRows) {
  const covered = { traffic: new Map(), destinations: new Map(), dns: new Map() };
  function add(map, bucket, amount) {
    map.set(bucket, (map.get(bucket) || 0) + amount);
  }
  const fiveMinutes = ts => Math.floor(Date.parse(ts) / 300000) * 300000;
  for (const fact of facts) {
    const bucket = fiveMinutes(fact.collected_at);
    if (fact.measurement_role !== "detail") add(covered.traffic, bucket, fact.bytes);
    if (fact.destination_key) add(covered.destinations, bucket, fact.bytes);
  }
  for (const row of dnsRows) add(covered.dns, fiveMinutes(row.aggregate_time), number(row.count || 1));
  const layers = [
    ["5min", "5min", "bucket_start_utc"], ["hour", "hourly", "hour_start_utc"],
    ["day", "daily", "day_start_utc"], ["week", "weekly", "week_start_utc"],
    ["month", "monthly", "month_start_utc"],
  ];
  const gaps = [];
  function check(table, column, totals, layer) {
    // Lanes overlap. Only the canonical tables can be compared by volume.
    const metric = layer ? "0" : table.startsWith("dns_log_") ? "sum(query_count)" : "sum(bytes)";
    const buckets = db.prepare(`select ${column} as ts, ${metric} as amount from ${table}
      ${layer ? "where bucket_granularity=?" : ""} group by 1 order by 1`).all(...(layer ? [layer] : []));
    const missing = buckets.filter(row => (totals.get(Date.parse(row.ts)) ?? -1) < row.amount);
    if (missing.length) gaps.push({ table, layer, count: missing.length, first: missing[0].ts, last: missing.at(-1).ts });
  }
  for (const [layer, suffix, column] of layers) {
    function starts(times) {
      if (layer === "5min") return times;
      const sums = new Map();
      for (const [ts, amount] of times) add(sums, Date.parse(bucketStartUtc(new Date(ts), layer)), amount);
      return sums;
    }
    const traffic = starts(covered.traffic);
    const destinations = starts(covered.destinations);
    const all = new Map([...traffic, ...destinations]);
    check(`client_traffic_${suffix}`, column, traffic);
    check(`client_destination_traffic_${suffix}`, column, destinations);
    check(`dns_log_${suffix}`, column, starts(covered.dns));
    for (const table of CLIENT_TRAFFIC_LANE_TABLES) check(table, "bucket_start_utc", all, layer);
  }
  // A restored database may contain the rankings without their lower layers.
  if (!facts.length) {
    for (const table of ["top_clients_window", "top_destinations_window"]) {
      const old = db.prepare(`select count(*) as count, min(computed_at_utc) as first, max(computed_at_utc) as last from ${table}`).get();
      if (old.count) gaps.push({ table, ...old });
    }
  }
  if (!facts.length && !dnsRows.length) status = "missing_source";
  else if (gaps.length) status = "partial";
  return { allowed: status === "ok", status, gaps, traffic_facts: facts.length, dns_rows: dnsRows.length };
}

function writeAggregateLayerStates(db, { model, table, timeColumn, mskKeyColumn, metricColumn = "bytes", startUtc, endUtc, sourceVersion, status = "ok", detail = {} }) {
  const rows = db.prepare(`
    select substr(${mskKeyColumn}, 1, 10) as window_key,
           count(*) as bucket_count,
           coalesce(sum(${metricColumn}), 0) as metric,
           min(${timeColumn}) as min_ts,
           max(${timeColumn}) as max_ts
      from ${table}
     where ${timeColumn} >= ?
       and ${timeColumn} < ?
     group by substr(${mskKeyColumn}, 1, 10)
  `).all(startUtc, endUtc);
  const all = rows.reduce((acc, row) => {
    acc.bucket_count += number(row.bucket_count);
    acc.metric += number(row.metric);
    if (!acc.min_ts || (row.min_ts && row.min_ts < acc.min_ts)) acc.min_ts = row.min_ts || acc.min_ts;
    if (!acc.max_ts || (row.max_ts && row.max_ts > acc.max_ts)) acc.max_ts = row.max_ts || acc.max_ts;
    return acc;
  }, { bucket_count: 0, metric: 0, min_ts: "", max_ts: "" });
  writeAggregateState(db, model, "all", endUtc, sourceVersion, status, { ...detail, ...all, range_start_utc: startUtc, range_end_utc: endUtc });
  for (const row of rows) {
    writeAggregateState(db, model, row.window_key, row.max_ts || endUtc, sourceVersion, status, {
      ...detail,
      bucket_count: number(row.bucket_count),
      metric: number(row.metric),
      min_ts: row.min_ts || "",
      max_ts: row.max_ts || "",
      range_start_utc: startUtc,
      range_end_utc: endUtc,
    });
  }
}

function rebuildTopWindows(db, window, payload, computedAt, trafficClass = "all") {
  db.prepare("delete from top_clients_window where window = ? and traffic_class = ?").run(window, trafficClass);
  db.prepare("delete from top_destinations_window where window = ? and traffic_class = ?").run(window, trafficClass);
  const insertClient = db.prepare(`
    insert into top_clients_window(window, traffic_class, rank, client_key, label, channel, route, bytes,
      via_vps_bytes, direct_bytes, unknown_bytes, flows, computed_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  (payload.devices || []).slice(0, 50).forEach((row, idx) => {
    insertClient.run(window, trafficClass, idx + 1, row.client_key || row.id || row.label || "", row.label || row.client_label || "", row.channel || "Unknown", row.route || "Unknown", aggregateTotalBytes(row), number(row.via_vps_bytes), number(row.direct_bytes), number(row.unknown_bytes), number(row.flows || 1), computedAt);
  });
  const insertDestination = db.prepare(`
    insert into top_destinations_window(window, traffic_class, rank, destination, channel, route, bytes,
      flows, observed_bytes, attributed_bytes, computed_at_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  (payload.dashboardAnalytics?.topDestinations || []).slice(0, 50).forEach((row, idx) => {
    insertDestination.run(window, trafficClass, idx + 1, row.label || row.destination || "", row.channel || "Unknown", row.route || "Unknown", number(row.bytes), number(row.flows || 1), number(row.bytes), row.accounting_bucket ? 0 : number(row.bytes), computedAt);
  });
}

function rebuildDnsPreparedWindows(db, sourceVersion, computedAt) {
  for (const window of ["today", "week", "month"]) {
    const bounds = mskWindowBounds(window, computedAt);
    const grouped = new Map();
    for (const segment of windowAggregateSegments(window, computedAt)) {
      const layer = segment.layer === "weekly" ? "week" : segment.layer === "daily" ? "day" : segment.layer === "hourly" ? "hour" : "5min";
      const meta = dnsRollupMeta[layer] || { sourceTable: "dns_log_5min", sourceTime: "bucket_start_utc" };
      const rows = db.prepare(`
        select client_key as client, client_ip, domain, qtype, catalog_status, route, confidence, sum(query_count) as count,
               max(${meta.sourceTime}) as event_ts
          from ${meta.sourceTable}
         where ${meta.sourceTime} >= ? and ${meta.sourceTime} < ?
         group by client_key, client_ip, domain, qtype, catalog_status, route, confidence
      `).iterate(segment.start, segment.end);
      for (const row of rows) {
        const key = [row.client, row.client_ip, row.domain, row.qtype, row.catalog_status, row.route, row.confidence].join("|");
        const current = grouped.get(key) || { ...row, count: 0 };
        current.count += number(row.count);
        if (String(row.event_ts || "") > String(current.event_ts || "")) current.event_ts = row.event_ts;
        grouped.set(key, current);
      }
    }
    const rows = Array.from(grouped.values()).sort((a, b) => number(b.count) - number(a.count) || String(b.event_ts || "").localeCompare(String(a.event_ts || ""))).slice(0, 500);
    writePreparedWindow(db, "dns_counts", window, "all", bounds, sourceVersion, computedAt, {
      generatedAt: computedAt,
      prepared: true,
      window,
      rows,
      total: rows.length,
    });
  }
}

function rebuildPreparedWindowPayloads(db, sourceVersion, computedAt) {
  const counterRows = deviceCounterRowsForWindow(db, "today", computedAt);
  recordDailyCounterVolumes(db, computedAt, counterRows);
  const counterScopes = new Set(counterRows.map(clientChannelKey));
  const todayFacts = windowAggregateSegments("today", computedAt).flatMap(segment =>
    Array.from(aggregateRowsFromLayer(db, segment.layer, segment.start, segment.end, false, true)))
    .filter(row => row.traffic_class !== "client" || !counterScopes.has(clientChannelKey(row)))
    .map(row => row.traffic_class === "personal_cloud" && counterScopes.has(clientChannelKey(row))
      ? { ...row, covered_by_counter: true }
      : row);
  const todayVolume = [...todayFacts, ...counterRows.map(row => ({ ...row, measurement_role: "volume" }))];
  const todayTimeline = [...todayFacts, ...counterRows.flatMap(({ client_key, traffic_class, channel, confidence, volume_intervals }) => volume_intervals.map(interval => ({
    ...interval, client_key, traffic_class, channel, confidence,
  })))];
  const windows = [];
  const todayCharts = new Map();
  const activityByStart = new Map();
  for (const window of ["today", "week", "month"]) {
    const bounds = mskWindowBounds(window, computedAt);
    const facts = aggregateRowsForWindow(db, window, computedAt, todayVolume);
    // Keep connection counts separate from every byte projection. Publish
    // them in the same transaction and never extend the raw evidence horizon.
    const from = maxIso(bounds.startUtc, isoMinusHours(computedAt, 24 * Math.min(2, trafficRetentionPolicy().rawDays)));
    if (!activityByStart.has(from)) {
      activityByStart.set(from, prepareProfileActivity(db, from, isoPlusMs(bounds.endUtc, 1)));
    }
    const profiles = activityByStart.get(from);
    writePreparedWindow(db, "profile_activity", window, "all", bounds, sourceVersion, computedAt,
      { from, through: bounds.endUtc, profiles });
    const payload = buildPreparedWindowPayload(db, window, facts, computedAt, "all", todayTimeline);
    for (const trafficClass of PREPARED_TRAFFIC_CLASSES) {
      const classPayload = trafficClass === "all" ? payload
        : buildPreparedWindowPayload(db, window, facts, computedAt, trafficClass, todayTimeline);
      // Week and month group rows by their latest activity, which cannot
      // reconstruct an hourly series. Publish the matching daily series.
      if (window === "today") todayCharts.set(trafficClass, classPayload.dashboardAnalytics.trafficToday);
      else classPayload.dashboardAnalytics.trafficToday = todayCharts.get(trafficClass);
      writePreparedWindow(db, "dashboard", window, trafficClass, bounds, sourceVersion, computedAt, classPayload);
      writePreparedWindow(db, "clients", window, trafficClass, bounds, sourceVersion, computedAt, {
        generatedAt: computedAt,
        prepared: true,
        window,
        trafficClass,
        rows: classPayload.devices,
        total: classPayload.devices.length,
      });
      writePreparedWindow(db, "reports_llm_safe", window, trafficClass, bounds, sourceVersion, computedAt, classPayload);
      rebuildTopWindows(db, window, classPayload, computedAt, trafficClass);
    }
    writeAggregateState(db, "dashboard", window, bounds.endUtc, sourceVersion, "ok", {
      rows: payload.flows?.length || 0,
      clients: payload.devices?.length || 0,
      window_start_utc: bounds.startUtc,
      window_end_utc: bounds.endUtc,
    });
    windows.push({ window, bounds, rows: payload.flows?.length || 0, clients: payload.devices?.length || 0 });
  }
  rebuildDnsPreparedWindows(db, sourceVersion, computedAt);
  return windows;
}

// Keep the raw fact array local to this stage. DNS and dashboard windows
// read the persisted layers in the same writer transaction.
function rebuildWindowTraffic(db, dirtyStart, computedAt, sourceVersion, previous, v3Day) {
  const from = bucketStartUtc(dirtyStart, "5min");
  const facts = flowFactsFromNormalized(db, from, computedAt);
  const { inputs, reused } = planBucketReplay(facts, previous?.v1);
  const verified = {};
  if (reused.size) {
    const actual = bucketOutputs(db, from, computedAt);
    for (const start of reused) {
      if (!actual[start] || actual[start] !== previous.outputs?.[start]) reused.delete(start);
      else verified[start] = actual[start];
    }
  }
  rebuildTrafficAggregates(db, facts, computedAt, dirtyStart, computedAt, sourceVersion, reused);
  const outputs = bucketOutputs(db, from, computedAt, verified);
  const metrics = { factCount: facts.length, inputBuckets: Object.keys(inputs).length, reusedBuckets: reused.size };
  writeAggregateState(db, "client_traffic_inputs", "all", computedAt, sourceVersion, "ok", {
    v1: inputs, outputs, v3_day_start_utc: v3Day, ...metrics,
  });
  return metrics;
}

export function rebuildPreparedWindows(db, computedAt = new Date().toISOString(), options = {}) {
  if (!db.inTransaction) return db.transaction(() => rebuildPreparedWindows(db, computedAt, options))();
  const { incremental = true, catalogMatch } = options;
  const sourceVersion = compactSourceVersion(options.sourceVersion ?? readModelSourceVersion(db));
  const rollingStart = aggregateDirtyStart(db, computedAt);
  // A v3 day can revise a route or recover a name before the rolling DNS
  // horizon. Do not widen DNS retention or erase retained history after a gap.
  const today = mskWindowBounds("today", computedAt).startUtc;
  const dailyFacts = db.prepare(`select 1 from normalized_flows
    where snapshot_type='traffic_facts' and ${FLOW_TIME} >= ? and ${FLOW_TIME} < ? limit 1`).get(today, computedAt);
  const marker = db.prepare(`select built_until_utc, detail_json from aggregate_state
    where model='client_traffic_inputs' and window_key='all' and status='ok'`).get();
  const previous = parseJson(marker?.detail_json, {});
  let dirtyStart = dailyFacts && today < rollingStart ? today : rollingStart;
  let v3Day = dailyFacts ? today : "";
  if (!dailyFacts && rollingStart > today && marker?.built_until_utc > today && marker.built_until_utc <= computedAt) {
    const first = Object.keys(previous?.v1 || {}).sort().find(start => start >= today && start < rollingStart
      && start < marker.built_until_utc && previous.outputs?.[start]);
    // Older markers lack the day field. Require retained v3 evidence in the
    // bucket that would extend the rebuild before discarding its output.
    const priorV3 = first && (previous?.v3_day_start_utc === undefined
      ? db.prepare(`select 1 from traffic_facts
          where coalesce(nullif(event_ts_utc, ''), collected_at) >= ?
            and coalesce(nullif(event_ts_utc, ''), collected_at) < min(?, ?)
            and collected_at <= ? limit 1`).get(first, isoPlusMs(first, 300000), marker.built_until_utc, marker.built_until_utc)
      : previous.v3_day_start_utc === today);
    if (priorV3) {
      dirtyStart = first;
      v3Day = today;
    }
  }
  // A crash between publishing a late poll and building the pyramid must
  // not lose the rebuild. Consume the marker in this same transaction.
  const { rawDays, fineDays } = trafficRetentionPolicy();
  const retained = isoMinusHours(computedAt, Math.min(rawDays, fineDays) * 24);
  const pending = db.prepare(`select min(window_key) as start from aggregate_state
    where model='client_traffic_midnight' and status='pending' and built_until_utc <= ?
      and window_key >= ?`).get(computedAt, retained).start;
  if (pending && pending < dirtyStart) {
    const day = bucketStartUtc(pending, "day");
    const dailyOnly = db.prepare(`select 1 from client_traffic_daily where day_start_utc = ?
      and not exists (select 1 from client_traffic_hourly where hour_start_utc >= ? and hour_start_utc < ?)
      limit 1`).get(day, day, isoPlusMs(day, 86400000));
    if (!dailyOnly) dirtyStart = pending;
  }
  const { factCount, inputBuckets, reusedBuckets } = rebuildWindowTraffic(db, dirtyStart, computedAt, sourceVersion, incremental ? previous : {}, v3Day);
  db.prepare(`delete from aggregate_state where model='client_traffic_midnight'
    and status='pending' and built_until_utc <= ?`).run(computedAt);
  const dnsStart = bucketStartUtc(rollingStart, "5min");
  const dnsEnd = parseSourceTimestamp(computedAt);
  rebuildDnsAggregates(db, computedAt, dnsStart, dnsEnd, catalogMatch);
  writeAggregateLayerStates(db, { model: "client_traffic_5min", table: "client_traffic_5min", timeColumn: "bucket_start_utc", mskKeyColumn: "bucket_msk_key", startUtc: bucketStartUtc(dirtyStart, "5min"), endUtc: computedAt, sourceVersion, detail: { dirty_start_utc: dirtyStart, fact_count: factCount } });
  writeAggregateLayerStates(db, { model: "client_traffic_hourly", table: "client_traffic_hourly", timeColumn: "hour_start_utc", mskKeyColumn: "hour_msk_key", startUtc: bucketStartUtc(dirtyStart, "hour"), endUtc: bucketRangeEndUtc(computedAt, "hour"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "hour") } });
  writeAggregateLayerStates(db, { model: "client_traffic_daily", table: "client_traffic_daily", timeColumn: "day_start_utc", mskKeyColumn: "day_msk_key", startUtc: bucketStartUtc(dirtyStart, "day"), endUtc: bucketRangeEndUtc(computedAt, "day"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "day") } });
  writeAggregateLayerStates(db, { model: "client_traffic_weekly", table: "client_traffic_weekly", timeColumn: "week_start_utc", mskKeyColumn: "week_msk_key", startUtc: bucketStartUtc(dirtyStart, "week"), endUtc: bucketRangeEndUtc(computedAt, "week"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "week") } });
  writeAggregateLayerStates(db, { model: "client_traffic_monthly", table: "client_traffic_monthly", timeColumn: "month_start_utc", mskKeyColumn: "month_msk_key", startUtc: bucketStartUtc(dirtyStart, "month"), endUtc: bucketRangeEndUtc(computedAt, "month"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "month") } });
  writeAggregateLayerStates(db, { model: "client_destination_traffic_5min", table: "client_destination_traffic_5min", timeColumn: "bucket_start_utc", mskKeyColumn: "bucket_msk_key", startUtc: bucketStartUtc(dirtyStart, "5min"), endUtc: computedAt, sourceVersion, detail: { dirty_start_utc: dirtyStart } });
  writeAggregateLayerStates(db, { model: "client_destination_traffic_hourly", table: "client_destination_traffic_hourly", timeColumn: "hour_start_utc", mskKeyColumn: "hour_msk_key", startUtc: bucketStartUtc(dirtyStart, "hour"), endUtc: bucketRangeEndUtc(computedAt, "hour"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "hour") } });
  writeAggregateLayerStates(db, { model: "client_destination_traffic_daily", table: "client_destination_traffic_daily", timeColumn: "day_start_utc", mskKeyColumn: "day_msk_key", startUtc: bucketStartUtc(dirtyStart, "day"), endUtc: bucketRangeEndUtc(computedAt, "day"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "day") } });
  writeAggregateLayerStates(db, { model: "client_destination_traffic_weekly", table: "client_destination_traffic_weekly", timeColumn: "week_start_utc", mskKeyColumn: "week_msk_key", startUtc: bucketStartUtc(dirtyStart, "week"), endUtc: bucketRangeEndUtc(computedAt, "week"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "week") } });
  writeAggregateLayerStates(db, { model: "client_destination_traffic_monthly", table: "client_destination_traffic_monthly", timeColumn: "month_start_utc", mskKeyColumn: "month_msk_key", startUtc: bucketStartUtc(dirtyStart, "month"), endUtc: bucketRangeEndUtc(computedAt, "month"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(dirtyStart, "month") } });
  writeAggregateLayerStates(db, { model: "dns_log_5min", table: "dns_log_5min", timeColumn: "bucket_start_utc", mskKeyColumn: "bucket_msk_key", metricColumn: "query_count", startUtc: dnsStart, endUtc: dnsEnd, sourceVersion, detail: { dirty_start_utc: dnsStart } });
  writeAggregateLayerStates(db, { model: "dns_log_hourly", table: "dns_log_hourly", timeColumn: "hour_start_utc", mskKeyColumn: "hour_msk_key", metricColumn: "query_count", startUtc: bucketStartUtc(rollingStart, "hour"), endUtc: bucketRangeEndUtc(computedAt, "hour"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(rollingStart, "hour") } });
  writeAggregateLayerStates(db, { model: "dns_log_daily", table: "dns_log_daily", timeColumn: "day_start_utc", mskKeyColumn: "day_msk_key", metricColumn: "query_count", startUtc: bucketStartUtc(rollingStart, "day"), endUtc: bucketRangeEndUtc(computedAt, "day"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(rollingStart, "day") } });
  writeAggregateLayerStates(db, { model: "dns_log_weekly", table: "dns_log_weekly", timeColumn: "week_start_utc", mskKeyColumn: "week_msk_key", metricColumn: "query_count", startUtc: bucketStartUtc(rollingStart, "week"), endUtc: bucketRangeEndUtc(computedAt, "week"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(rollingStart, "week") } });
  writeAggregateLayerStates(db, { model: "dns_log_monthly", table: "dns_log_monthly", timeColumn: "month_start_utc", mskKeyColumn: "month_msk_key", metricColumn: "query_count", startUtc: bucketStartUtc(rollingStart, "month"), endUtc: bucketRangeEndUtc(computedAt, "month"), sourceVersion, detail: { dirty_start_utc: bucketStartUtc(rollingStart, "month") } });
  const windows = rebuildPreparedWindowPayloads(db, sourceVersion, computedAt);
  return { factCount, sourceVersion, windows, inputBuckets, reusedBuckets };
}

export function repairAggregateRange(db, options = {}) {
  const computedAt = options.computedAt || new Date().toISOString();
  const sourceVersion = compactSourceVersion(readModelSourceVersion(db));
  const fromRaw = options.fromUtc || options.from || "";
  const toRaw = options.toUtc || options.to || computedAt;
  if (!fromRaw) throw new Error("repairAggregateRange requires fromUtc");
  const requestedStart = parseSourceTimestamp(fromRaw);
  const requestedEnd = parseSourceTimestamp(toRaw);
  if (Date.parse(requestedStart) >= Date.parse(requestedEnd)) {
    throw new Error("repairAggregateRange requires a valid [fromUtc, toUtc) range");
  }
  // A bounded repair replaces complete five-minute buckets. Re-read both
  // boundary buckets in full, even if the caller split a range inside one.
  const fromUtc = options.full ? requestedStart : bucketStartUtc(requestedStart, "5min");
  const toUtc = options.full ? requestedEnd : bucketRangeEndUtc(requestedEnd, "5min");
  const dryRun = Boolean(options.dryRun);
  const key = repairRangeKey(fromUtc, toUtc);
  const stats = sourceStatsForRange(db, fromUtc, toUtc);
  let status = repairStatusForSource(stats, fromUtc, toUtc);
  const trafficSourceRows = sourceRowCount(stats, true);
  const dnsSourceRows = number(stats.normalized_dns?.rows) || number(stats.dns_query_log?.rows);
  let facts, plan;
  if (options.full) {
    facts = flowFactsFromNormalized(db, fromUtc, toUtc);
    plan = fullRepairPlan(db, status, facts, Array.from(dnsRowsForAggregateRange(db, fromUtc, toUtc)));
    status = plan.status;
    if (dryRun || !plan.allowed) return { status, dryRun, repaired: false, fromUtc, toUtc, sourceVersion, source: stats, plan };
    clearTrafficReadModels(db);
  }
  const detail = {
    repair_from_utc: fromUtc,
    repair_to_utc: toUtc,
    dry_run: dryRun,
    source: stats,
  };
  if (dryRun) return { status, dryRun, fromUtc, toUtc, sourceVersion, source: stats };
  if (status === "missing_source") {
    for (const model of ["repair_aggregates", "client_traffic_5min", "client_traffic_hourly", "client_traffic_daily", "dns_log_5min"]) {
      writeAggregateState(db, model, key, toUtc, sourceVersion, "missing_source", detail);
    }
    return { status, repaired: false, fromUtc, toUtc, sourceVersion, source: stats };
  }
  writeAggregateState(db, "repair_aggregates", key, toUtc, sourceVersion, "repairing", detail);
  try {
    facts ??= trafficSourceRows > 0 ? flowFactsFromNormalized(db, fromUtc, toUtc) : [];
    if (trafficSourceRows > 0) {
      db.prepare("delete from aggregate_state where model='client_traffic_inputs'").run();
      rebuildTrafficAggregates(db, facts, computedAt, fromUtc, toUtc, sourceVersion);
      writeAggregateLayerStates(db, { model: "client_traffic_5min", table: "client_traffic_5min", timeColumn: "bucket_start_utc", mskKeyColumn: "bucket_msk_key", startUtc: bucketStartUtc(fromUtc, "5min"), endUtc: toUtc, sourceVersion, status, detail: { ...detail, fact_count: facts.length } });
      writeAggregateLayerStates(db, { model: "client_traffic_hourly", table: "client_traffic_hourly", timeColumn: "hour_start_utc", mskKeyColumn: "hour_msk_key", startUtc: bucketStartUtc(fromUtc, "hour"), endUtc: bucketRangeEndUtc(toUtc, "hour"), sourceVersion, status, detail });
      writeAggregateLayerStates(db, { model: "client_traffic_daily", table: "client_traffic_daily", timeColumn: "day_start_utc", mskKeyColumn: "day_msk_key", startUtc: bucketStartUtc(fromUtc, "day"), endUtc: bucketRangeEndUtc(toUtc, "day"), sourceVersion, status, detail });
    } else {
      for (const model of ["client_traffic_5min", "client_traffic_hourly", "client_traffic_daily"]) {
        writeAggregateState(db, model, key, toUtc, sourceVersion, "missing_source", detail);
      }
    }
    if (dnsSourceRows > 0) {
      rebuildDnsAggregates(db, computedAt, fromUtc, toUtc);
      writeAggregateLayerStates(db, { model: "dns_log_5min", table: "dns_log_5min", timeColumn: "bucket_start_utc", mskKeyColumn: "bucket_msk_key", metricColumn: "query_count", startUtc: fromUtc, endUtc: toUtc, sourceVersion, status, detail });
    } else {
      writeAggregateState(db, "dns_log_5min", key, toUtc, sourceVersion, "missing_source", detail);
    }
    const windows = rebuildPreparedWindowPayloads(db, sourceVersion, computedAt);
    writeAggregateState(db, "repair_aggregates", key, toUtc, sourceVersion, status, { ...detail, fact_count: facts.length, windows });
    return { status, repaired: true, fromUtc, toUtc, sourceVersion, factCount: facts.length, windows, source: stats, plan };
  } catch (error) {
    writeAggregateState(db, "repair_aggregates", key, toUtc, sourceVersion, "error", { ...detail, error: error.message });
    throw error;
  }
}

export function rebuildAllTrafficReadModels(db, options = {}) {
  return db.transaction(() => {
    const computedAt = options.computedAt || new Date().toISOString();
    const toUtc = options.toUtc || computedAt;
    const first = earliestSourceTimestamp(db);
    const fromUtc = options.fromUtc || (first && first < toUtc ? first : isoMinusHours(toUtc, 24));
    return repairAggregateRange(db, { fromUtc, toUtc, computedAt, full: true, dryRun: options.dryRun });
  })();
}

function readModelSourceVersion(db) {
  return db
    .prepare("select id, type, collected_at from snapshots order by id")
    .all()
    .map((row) => `${row.id}:${row.type}:${row.collected_at}`)
    .join("|") || "empty";
}

function compactSourceVersion(value) {
  const sourceVersion = text(value);
  if (sourceVersion.length <= 512) return sourceVersion;
  return `sha256:${crypto.createHash("sha256").update(sourceVersion).digest("hex")}`;
}

function matchDomainSuffix(lookup) {
  return (domain) => {
    const key = domainKey(domain);
    if (!key) return undefined;
    const labels = key.split(".");
    for (let index = 0; index < labels.length; index += 1) {
      const match = lookup(labels.slice(index).join("."));
      if (match) return match;
    }
    return undefined;
  };
}

function buildCatalogMatcher(db) {
  const catalogRows = db.prepare("select domain, entry_type from normalized_catalog order by collected_at desc, rowid desc").iterate();
  const exact = new Map();
  for (const row of catalogRows) {
    const key = domainKey(row.domain);
    if (key && !exact.has(key)) exact.set(key, row);
  }
  return matchDomainSuffix(key => exact.get(key));
}

function identityKey(row, raw = parseJson(row.raw_json || row.evidence_json, {})) {
  return text(
    raw.device_key ||
      raw.client_key ||
      raw.canonical_hint ||
      raw.profile ||
      raw.device_id ||
      row.device_id ||
      row.client ||
      row.client_ip ||
      row.ip ||
      row.label,
    "unknown"
  );
}

function catalogMatchFor(domain, catalogRows) {
  if (typeof catalogRows === "function") return catalogRows(domain);
  return catalogRows.find((row) => suffixMatch(domain, row.domain));
}

function catalogStatus(match) {
  const kind = text(match?.entry_type || "").toLowerCase();
  if (kind === "managed" || kind === "auto") return "managed";
  if (kind === "candidates") return "candidate";
  if (kind === "blocked") return "blocked";
  return "unknown";
}

function routeForDns(match, row) {
  const status = catalogStatus(match);
  if (status === "managed") return "VPS";
  if (status === "blocked") return "Blocked";
  if (status === "candidate") return "Review";
  return text(row.route || "Direct");
}

function routeFromSplit(vps, direct, unknown = 0) {
  if (vps > 0 && direct > 0) return "Mixed";
  if (vps > 0) return "VPS";
  if (direct > 0) return "Direct";
  return unknown > 0 ? "Unknown" : "Unknown";
}

function usefulDeviceLabel(row) {
  const label = text(row.label || "");
  const profile = text(row.profile || "");
  if (profile && /^(mobile-client|report-mobile-profile)-\d+$/i.test(label)) return profile;
  return text(row.device_label || row.label || row.profile || row.ip || row.id, "Unknown device");
}

// DNS history can roll off before the LAN sample it described. Only reuse a
// verified name for that very measurement, never for a neighbouring flow.
function reconcileSampleDns(source, previousDns, clientKey, channel) {
  if (!source.fact_id || !source.sample_id || source.evidence_level !== "flow_sample" ||
      source.allocation_basis !== "observed_delta" || source.sni || source.domain || source.qname) return source;
  const evidence = previousDns.get(source.fact_id, clientKey, channel);
  if (!evidence) return source;
  const previous = parseJson(evidence, {});
  const identity = ["fact_id", "sample_id", "client_key", "client_ip", "channel", "event_ts_utc", "destination_ip",
    "destination_port", "protocol", "bytes", "bytes_up", "bytes_down", "evidence_level", "allocation_basis"];
  if (!previous || !identity.every(field => text(source[field]) && text(source[field]) === text(previous[field])) ||
      source.connections !== previous.connections || source.device_key !== previous.device_key) return source;

  const prior = parseJson(previous.evidence_json);
  const next = parseJson(source.evidence_json);
  // An explicit rejection of a descriptor is different from DNS history
  // ageing out. Never undo that rejection or cross a stream generation.
  if (prior.sample?.stream_key !== next.sample?.stream_key ||
      (next.sample?.name_source === "shared" && previous.dns_status !== "shared") ||
      (["dns_answer", "flow_host", "invalid"].includes(next.sample?.name_source) &&
       source.dns_status === "no_match" && !source.connection_host)) return source;
  const oldName = previous.dns_qname || previous.connection_host;
  const newName = source.dns_qname || source.connection_host;
  // Never forget a competing name when a subsequent report is shorter.
  // Only complete sets attested by traffic-facts can support an app match.
  if (previous.dns_status === "shared" || source.dns_status === "shared" ||
      (oldName && newName && domainKey(oldName) !== domainKey(newName))) {
    const shared = [previous, source].filter(row => row.dns_status === "shared");
    const candidates = new Set(shared.flatMap(row => row.dns_candidate_domains || []));
    const complete = shared.every(row => Array.isArray(row.dns_candidate_domains) && row.dns_candidate_domains.length >= 2) &&
      [oldName, newName].every(name => !name || candidates.has(name)) && candidates.size <= 32;
    if (source.dns_status === "shared" && (!source.dns_candidate_domains ||
        (complete && candidates.size === source.dns_candidate_domains.length))) return source;
    return {
      ...source, destination: source.destination_ip, destination_kind: "ip", destination_confidence: "ip_only",
      dns_qname: "", dns_link_id: "", dns_status: "shared", dns_link_confidence: "low", dns_ts_source: "",
      dns_answer_ip: "", connection_host: "", dns_candidate_domains: complete ? [...candidates] : [],
    };
  }
  if (source.dns_status !== "no_match" || source.dns_link_confidence !== "no_dns_match" ||
      source.destination !== source.destination_ip || source.destination_kind !== "ip" ||
      source.dns_link_id || source.link_id || source.dns_qname || source.dns_answer_ip || source.answer_ip ||
      source.app || source.family) return source;
  if (hasConnectionHost(previous)) {
    return { ...source, destination: previous.connection_host, destination_kind: "domain",
      connection_host: previous.connection_host, destination_confidence: "connection_host", traffic_class: previous.traffic_class };
  }
  const exact = previous.dns_status === "exact" && previous.dns_link_confidence === "high";
  const anchored = previous.dns_status === "approximate_ts" && previous.dns_link_confidence === "medium" &&
    previous.connections === 1 && prior.dns_link_type === "connection_start";
  if ((!exact && !anchored) ||
      !previous.dns_link_id || previous.dns_answer_ip !== source.destination_ip ||
      !["source_seconds", "source_timestamp"].includes(previous.dns_ts_source) ||
      !firstDomainLike(previous.dns_qname) || previous.destination !== previous.dns_qname ||
      previous.destination_kind !== "domain" || previous.sni) return source;
  return {
    ...source, destination: previous.destination, destination_kind: "domain", traffic_class: previous.traffic_class,
    destination_confidence: previous.destination_confidence, dns_qname: previous.dns_qname,
    dns_answer_ip: previous.dns_answer_ip, dns_link_id: previous.dns_link_id, dns_status: previous.dns_status,
    dns_link_confidence: previous.dns_link_confidence, dns_ts_source: previous.dns_ts_source,
    evidence_json: json({ ...next, dns_link_type: prior.dns_link_type }),
  };
}

function normalizeTrafficFacts(db, snapshotId, type, collectedAt, payload) {
  const previousDns = db.prepare(`
    select evidence_json from traffic_facts where fact_id = ? and client_key = ? and channel = ?
      and (dns_status in ('exact', 'shared', 'approximate_ts') or destination_confidence='connection_host')
  `).pluck();
  const replaceFlow = db.prepare("delete from normalized_flows where snapshot_type = 'traffic_facts' and json_valid(raw_json) and json_extract(raw_json, '$.fact_id') = ?");
  // A v3 DNS link belongs to one sample. Its id can change when the DNS log
  // rotates, so remove duplicates by the previous fact before replacing it.
  const replaceSampleLink = db.prepare(`
    delete from traffic_dns_links where rowid in (
      select l.rowid from traffic_facts f join traffic_dns_links l
        on l.client_ip = f.client_ip and l.destination_ip = f.destination_ip and l.id = f.dns_link_id
      where f.fact_id = ? and f.evidence_level = 'flow_sample' and f.dns_link_id <> ''
      order by l.collected_at desc, l.rowid desc limit -1 offset ?
    )
  `);
  const registry = loadDeviceAttributions();
  const networkHints = buildInventoryNetworkHints(db, registry);
  const deviceInsert = db.prepare(`
    insert into normalized_devices(snapshot_id, snapshot_type, collected_at, device_id, label, ip, hostname, mac, channel, route, confidence, total_bytes, via_vps_bytes, direct_bytes, raw_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const clientInsert = db.prepare(`
    insert or replace into traffic_clients(snapshot_id, collected_at, client_key, client_label, client_ip, hostname, mac_hash, channel, route, traffic_class, total_bytes, via_vps_bytes, direct_bytes, unknown_bytes, identity_confidence, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of payload.clients || []) {
    const resolved = resolveOperatorClient({ ...row, raw: row }, registry, networkHints);
    const split = signedByteSplit(row, row.route, aggregateTotalBytes(row));
    const key = resolved.client_key;
    const label = resolved.client_label;
    const channel = resolved.channel;
    clientInsert.run(
      snapshotId,
      collectedAt,
      key,
      label,
      text(row.client_ip || row.ip || ""),
      text(row.hostname || row.host || ""),
      text(row.mac_hash || ""),
      channel,
      text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown"),
      text(row.traffic_class || flowTrafficClass(row), "client"),
      split.totalBytes,
      split.viaVpsBytes,
      split.directBytes,
      split.unknownBytes,
      text(row.identity_confidence || row.confidence || "unknown", "unknown"),
      json(row)
    );
    deviceInsert.run(
      snapshotId,
      type,
      collectedAt,
      key,
      label,
      text(row.client_ip || row.ip || ""),
      text(row.hostname || row.host || ""),
      "",
      channel,
      text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown"),
      confidence(row.identity_confidence || row.confidence, "unknown"),
      split.totalBytes,
      split.viaVpsBytes,
      split.directBytes,
      json(row)
    );
  }

  const factInsert = db.prepare(`
    insert or replace into traffic_facts(fact_id, snapshot_id, collected_at, event_ts_utc, observed_at_utc, display_ts_utc, time_precision, client_key, client_label, client_ip, device_key, channel, route, intended_route, traffic_class, destination, destination_kind, destination_ip, destination_port, dns_qname, dns_answer_ip, sni, policy, matched_rule, outbound, bytes, via_vps_bytes, direct_bytes, unknown_bytes, connections, identity_confidence, byte_confidence, destination_confidence, allocation_basis, evidence_level, confidence, evidence_json, protocol, bytes_up, bytes_down, route_source, route_basis, matched_ipset, egress_iface, fwmark, route_verification, route_status, dns_link_id, dns_link_confidence, dns_status, dns_ts_source, accounting_status)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const flowInsert = db.prepare(`
    insert into normalized_flows(snapshot_id, snapshot_type, collected_at, client, channel, destination, route, intended_route, confidence, bytes, connections, protocol, client_ip, destination_ip, destination_port, dns_qname, dns_answer_ip, sni, outbound, matched_rule, rule_set, egress_ip, egress_asn, egress_country, event_ts, event_ts_utc, observed_at_utc, display_ts_utc, time_precision, ts_confidence, source_log, traffic_class, via_vps_bytes, direct_bytes, unknown_bytes, bytes_up, bytes_down, route_source, route_basis, matched_ipset, route_verification, route_status, dns_link_id, dns_link_confidence, dns_status, dns_ts_source, accounting_status, raw_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const dnsLinkInsert = db.prepare(`
    insert into traffic_dns_links(snapshot_id, collected_at, client_key, client_ip, domain, destination, link_type, confidence, evidence_json, id, destination_ip, destination_port, protocol, dns_answer_ip, dns_event_ts_utc, dns_ts_source, flow_event_ts_utc)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const dnsLinksById = new Map((payload.dns_links || []).filter(link => link.id || link.dns_link_id)
    .map((link) => [text(link.id || link.dns_link_id), link]));
  const prior = previousDayFlows(db, collectedAt, payload);
  const current = payload.traffic_facts || [];
  // A read committed before midnight can rebuild afterwards. The handoff
  // will skip those occupied polls, so remember them at first publication.
  const dayEnd = payload.source?.period === "today" && payload.source.source_report === "traffic-evidence"
    ? isoPlusMs(mskWindowBounds("today", collectedAt).startUtc, 86400000) : "";
  const lastHour = dayEnd && isoMinusHours(dayEnd, 1);
  const pending = new Set();
  const priorLinks = new Map();
  if (prior.length) {
    const links = Array.isArray(payload.previous_day.dns_links) ? payload.previous_day.dns_links : [];
    for (const link of links) if (link?.id) priorLinks.set(link.id, link);
  }
  const sources = prior.length ? current.concat(prior) : current;
  for (const [index, source] of sources.entries()) {
    const resolved = resolveOperatorClient({ ...source, raw: source }, registry, networkHints);
    const row = reconcileSampleDns(source, previousDns, resolved.client_key, resolved.channel);
    const timing = timestampContract(row, collectedAt);
    const eventTs = eventTimestamp(row, collectedAt);
    if (index >= current.length || (lastHour && row.evidence_level === "flow_sample" &&
        eventTs >= lastHour && eventTs < dayEnd)) pending.add(eventTs);
    const split = signedByteSplit(row, row.route, aggregateTotalBytes(row));
    const key = resolved.client_key;
    const label = resolved.client_label;
    const channel = resolved.channel;
    const links = index < current.length ? dnsLinksById : priorLinks;
    const linkedDns = row === source ? links.get(text(row.dns_link_id || row.link_id)) : undefined;
    const destination = resolvedTrafficDestination(row, linkedDns);
    const dnsQname = resolvedDnsQname(row, linkedDns);
    const rowConfidence = confidence(row.confidence || row.byte_confidence, "estimated");
    const trafficClass = text(row.traffic_class || flowTrafficClass(row), "client");
    const factId = text(row.fact_id || `${snapshotId}:${key}:${destination}:${eventTs}`, `${snapshotId}:${key}`);
    if (source.fact_id && source.evidence_level === "flow_sample") {
      // Reconciled DNS survives expiry with the original proof and timestamp.
      // A fresh answer replaces it below. Shared or rejected evidence clears it.
      replaceSampleLink.run(factId, row !== source && dnsQname ? 1 : 0);
    }
    const rawJson = json(row);
    factInsert.run(
      factId,
      snapshotId,
      collectedAt,
      timing.eventTsUtc,
      timing.observedAtUtc,
      timing.displayTsUtc,
      timing.timePrecision,
      key,
      label,
      text(row.client_ip || row.ip || ""),
      resolved.device_key || text(row.device_key || ""),
      channel,
      text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown"),
      intendedRoute(row),
      trafficClass,
      destination,
      text(row.destination_kind || ""),
      destinationIp(row),
      text(row.destination_port || row.port || ""),
      dnsQname,
      text(row.dns_answer_ip || row.answer_ip || ""),
      text(row.sni || ""),
      text(row.policy || ""),
      text(row.matched_rule || row.rule || row.rule_name || ""),
      text(row.outbound || row.sing_box_outbound || ""),
      split.totalBytes,
      split.viaVpsBytes,
      split.directBytes,
      split.unknownBytes,
      number(row.connections || row.total_connections),
      text(row.identity_confidence || ""),
      text(row.byte_confidence || row.bytes_confidence || ""),
      text(row.destination_confidence || row.destination_evidence || ""),
      text(row.allocation_basis || ""),
      text(row.evidence_level || ""),
      rowConfidence,
      rawJson,
      text(row.protocol || ""),
      number(row.bytes_up || row.out_bytes),
      number(row.bytes_down || row.in_bytes),
      text(row.route_source || ""),
      text(row.route_basis || ""),
      text(row.matched_ipset || ""),
      text(row.egress_iface || ""),
      text(row.fwmark || ""),
      text(row.route_verification || ""),
      routeStatus(row),
      text(row.dns_link_id || ""),
      text(row.dns_link_confidence || ""),
      dnsStatus(row),
      dnsTsSource(row),
      text(row.accounting_status || "ok")
    );
    replaceFlow.run(factId);
    flowInsert.run(
      snapshotId,
      type,
      collectedAt,
      label,
      channel,
      destination,
      text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown"),
      intendedRoute(row),
      rowConfidence,
      split.totalBytes,
      number(row.connections || row.total_connections),
      text(row.protocol || ""),
      text(row.client_ip || row.ip || ""),
      destinationIp(row),
      text(row.destination_port || row.port || ""),
      dnsQname,
      text(row.dns_answer_ip || row.answer_ip || ""),
      text(row.sni || ""),
      text(row.outbound || row.sing_box_outbound || ""),
      text(row.matched_rule || row.rule || row.rule_name || ""),
      text(row.policy || row.rule_set || ""),
      visibleIp(row),
      text(row.egress_asn || ""),
      text(row.egress_country || ""),
      eventTs,
      timing.eventTsUtc,
      timing.observedAtUtc,
      timing.displayTsUtc,
      timing.timePrecision,
      text(row.ts_confidence || ""),
      (Array.isArray(row.sources) ? row.sources[0] : "") || "",
      trafficClass,
      split.viaVpsBytes,
      split.directBytes,
      split.unknownBytes,
      number(row.bytes_up || row.out_bytes),
      number(row.bytes_down || row.in_bytes),
      text(row.route_source || ""),
      text(row.route_basis || ""),
      text(row.matched_ipset || ""),
      text(row.route_verification || ""),
      routeStatus(row),
      text(row.dns_link_id || ""),
      text(row.dns_link_confidence || ""),
      dnsStatus(row),
      dnsTsSource(row),
      text(row.accounting_status || "ok"),
      rawJson
    );
    syncTrafficIntelligence(db, snapshotId, collectedAt, {
      ...row,
      fact_id: factId,
      client_key: key,
      client_ip: text(row.client_ip || row.ip || ""),
      destination,
      destination_ip: destinationIp(row),
      dns_qname: dnsQname,
      traffic_class: trafficClass,
      intended_route: intendedRoute(row),
      route_status: routeStatus(row),
      dns_status: dnsStatus(row),
      dns_ts_source: dnsTsSource(row),
    });
    const domain = dnsQname;
    if (domain && row === source) {
      const linkedDnsEvidence = linkedDns || row;
      dnsLinkInsert.run(
        snapshotId,
        collectedAt,
        key,
        text(row.client_ip || row.ip || ""),
        text(linkedDnsEvidence.domain || domain),
        text(linkedDnsEvidence.destination || destination),
        text(linkedDnsEvidence.link_type || row.allocation_basis || "dns_link"),
        text(linkedDnsEvidence.confidence || row.destination_confidence || row.confidence || "unknown"),
        json(linkedDnsEvidence),
        text(row.dns_link_id || row.link_id || `${snapshotId}:${key}:${domain}:${destinationIp(row)}`),
        text(linkedDnsEvidence.destination_ip || destinationIp(row)),
        text(linkedDnsEvidence.destination_port || row.destination_port || row.port || ""),
        text(linkedDnsEvidence.protocol || row.protocol || ""),
        text(linkedDnsEvidence.dns_answer_ip || row.dns_answer_ip || row.answer_ip || ""),
        text(linkedDnsEvidence.dns_event_ts_utc || ""),
        text(linkedDnsEvidence.dns_ts_source || row.dns_ts_source || ""),
        text(linkedDnsEvidence.flow_event_ts_utc || row.event_ts_utc || "")
      );
    }
    insertEvent(db, snapshotId, "traffic.fact", eventTs, {
      event_id: factId,
      client: label,
      channel,
      destination,
      route: text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown"),
      confidence: rowConfidence,
      client_ip: text(row.client_ip || row.ip || ""),
      destination_ip: destinationIp(row),
      destination_port: text(row.destination_port || row.port || ""),
      dns_qname: dnsQname,
      dns_answer_ip: text(row.dns_answer_ip || row.answer_ip || ""),
      sni: text(row.sni || ""),
      outbound: text(row.outbound || row.sing_box_outbound || ""),
      matched_rule: text(row.matched_rule || row.rule || row.rule_name || ""),
      rule_set: text(row.policy || row.rule_set || ""),
      timing,
      summary: `${label} -> ${destination} via ${text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown")}`,
      raw: row,
    });
  }

  // The aggregate cutoff is exclusive. A poll ahead of the collector clock
  // must survive a rebuild ending at or before its timestamp.
  for (const ts of pending) {
    const ready = maxIso(collectedAt, isoPlusMs(ts, 1));
    writeAggregateState(db, "client_traffic_midnight", ts, ready, String(snapshotId), "pending");
  }
  const gapInsert = db.prepare(`
    insert or replace into traffic_attribution_gaps(gap_id, snapshot_id, collected_at, scope, client_key, client_label, client_ip, channel, route, destination, bytes, via_vps_bytes, direct_bytes, unknown_bytes, reason, allocation_basis, evidence_level, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of payload.attribution_gaps || []) {
    const split = signedByteSplit(row, row.route, aggregateTotalBytes(row));
    gapInsert.run(
      text(row.gap_id || `${snapshotId}:${row.scope || "gap"}:${row.destination || row.client_key || ""}`, `${snapshotId}:gap`),
      snapshotId,
      collectedAt,
      text(row.scope || "traffic"),
      text(row.client_key || ""),
      text(row.client_label || row.client || ""),
      text(row.client_ip || row.ip || ""),
      text(row.channel || inferChannel(row), "Unknown"),
      text(row.route || routeFromSplit(split.viaVpsBytes, split.directBytes, split.unknownBytes), "Unknown"),
      text(row.destination || row.reason || "attribution gap"),
      split.totalBytes,
      split.viaVpsBytes,
      split.directBytes,
      split.unknownBytes,
      text(row.reason || row.unattributed_reason || ""),
      text(row.allocation_basis || "unattributed_bucket"),
      text(row.evidence_level || "gap"),
      json(row)
    );
  }
  evaluateFilterDecisionsForSnapshot(db, snapshotId, collectedAt);
}

function filterRuleMatchesFact(rule, fact) {
  const kind = text(rule.match_kind).toLowerCase();
  const value = text(rule.match_value).toLowerCase();
  if (!value) return null;
  const domain = text(fact.dns_qname || fact.destination).toLowerCase();
  const destinationIp = text(fact.destination_ip).toLowerCase();
  const clientKey = text(fact.client_key).toLowerCase();
  const route = text(fact.route).toLowerCase();
  const trafficClass = text(fact.traffic_class).toLowerCase();
  if (kind === "domain" && domain === value) return { field: "domain", value: domain };
  if (kind === "domain_suffix" && (domain === value || domain.endsWith(`.${value}`))) return { field: "domain", value: domain };
  if (kind === "ip" && destinationIp === value) return { field: "destination_ip", value: destinationIp };
  if (kind === "client_key" && clientKey === value) return { field: "client_key", value: clientKey };
  if (kind === "route" && route === value) return { field: "route", value: route };
  if (kind === "category" && trafficClass === value) return { field: "traffic_class", value: trafficClass };
  return null;
}

function evaluateFilterDecisionsForSnapshot(db, snapshotId, observedAtUtc) {
  const rules = db.prepare("select * from filter_rules where enabled = 1 and dry_run = 1 order by priority asc, rule_id asc").all();
  if (rules.length === 0) return { decisions: 0 };
  const facts = db.prepare(`select fact_id, client_key, client_ip, destination, destination_ip, dns_qname,
    observed_at_utc, event_ts_utc, route, traffic_class from traffic_facts where snapshot_id = ?`).all(snapshotId);
  const insert = db.prepare(`
    insert or replace into filter_decisions(decision_id, snapshot_id, observed_at_utc, rule_id, client_key, client_ip,
      destination, destination_ip, matched_field, matched_value, would_have_action, applied, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);
  let decisions = 0;
  for (const fact of facts) {
    for (const rule of rules) {
      const match = filterRuleMatchesFact(rule, fact);
      if (!match) continue;
      const decisionId = crypto.createHash("sha256")
        .update([snapshotId, fact.fact_id, rule.rule_id, match.field, match.value].join("|"))
        .digest("hex")
        .slice(0, 32);
      insert.run(
        decisionId,
        String(snapshotId),
        text(fact.observed_at_utc || fact.event_ts_utc || observedAtUtc),
        text(rule.rule_id),
        text(fact.client_key),
        text(fact.client_ip),
        text(fact.destination),
        text(fact.destination_ip),
        match.field,
        match.value,
        text(rule.action || "monitor"),
        json({ dry_run: true, fact_id: fact.fact_id, rule })
      );
      decisions += 1;
    }
  }
  return { decisions };
}

function normalizeTraffic(db, snapshotId, type, collectedAt, payload) {
  if (type === "traffic_summary") recordNetworkBoundary(db, collectedAt, payload);
  const deviceInsert = db.prepare(`
    insert into normalized_devices(snapshot_id, snapshot_type, collected_at, device_id, label, ip, hostname, mac, channel, route, confidence, total_bytes, via_vps_bytes, direct_bytes, raw_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of [...(payload.devices || []), ...(payload.home_reality_clients || [])]) {
    deviceInsert.run(
      snapshotId,
      type,
      collectedAt,
      text(row.id || row.ip || row.profile || row.label, "unknown-device"),
      usefulDeviceLabel(row),
      text(row.ip || row.client_ip || ""),
      text(row.hostname || row.host || ""),
      text(row.mac || row.mac_address || ""),
      inferChannel(row),
      text(row.route || "Unknown"),
      confidence(row.confidence, "estimated"),
      number(row.total_bytes),
      number(row.via_vps_bytes || row.reality_bytes),
      number(row.direct_bytes || row.wan_bytes),
      json(row)
    );
  }

  const flowInsert = db.prepare(`
    insert into normalized_flows(snapshot_id, snapshot_type, collected_at, client, channel, destination, route, confidence, bytes, connections, protocol, client_ip, destination_ip, destination_port, dns_qname, dns_answer_ip, sni, outbound, matched_rule, rule_set, egress_ip, egress_asn, egress_country, event_ts, event_ts_utc, observed_at_utc, display_ts_utc, time_precision, ts_confidence, source_log, traffic_class, via_vps_bytes, direct_bytes, unknown_bytes, raw_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of [...(payload.app_flows || []), ...(payload.destinations || []), ...(payload.route_events || [])]) {
    const route = text(row.route || routeFromTraffic(row));
    const channel = inferChannel(row);
    const client = text(row.canonical_hint || row.profile || row.client || row.label || row.channel || "");
    const destination = resolvedTrafficDestination(row);
    const dnsQname = resolvedDnsQname(row);
    const rowConfidence = confidence(row.confidence, "estimated");
    const eventTs = eventTimestamp(row, collectedAt);
    const timing = timestampContract(row, collectedAt);
    const rawRefs = Array.isArray(row.raw_refs) ? row.raw_refs : [];
    const bytes = aggregateTotalBytes(row);
    const split = signedByteSplit(row, route, bytes);
    const trafficClass = flowTrafficClass(row);
    maybeLogCounterDrift(db, collectedAt, { ...row, client, destination }, split);
    flowInsert.run(
      snapshotId,
      type,
      collectedAt,
      client,
      channel,
      destination,
      route,
      rowConfidence,
      bytes,
      number(row.connections || row.total_connections),
      text(row.protocol || ""),
      text(row.client_ip || row.ip || ""),
      destinationIp(row),
      text(row.destination_port || row.port || ""),
      dnsQname,
      text(row.dns_answer_ip || row.answer_ip || ""),
      text(row.sni || ""),
      text(row.sing_box_outbound || row.outbound || outboundFor(row)),
      text(row.matched_rule || row.rule || row.rule_name || row.catalog_rule || ""),
      text(row.rule_set || ""),
      visibleIp(row),
      text(row.egress_asn || row.asn || ""),
      text(row.egress_country || row.country || ""),
      eventTs,
      timing.eventTsUtc,
      timing.observedAtUtc,
      timing.displayTsUtc,
      timing.timePrecision,
      text(row.ts_confidence || ""),
      text(rawRefs[0]?.source_log || rawRefs[0]?.source || ""),
      trafficClass,
      split.viaVpsBytes,
      split.directBytes,
      split.unknownBytes,
      json(row)
    );
    insertEvent(db, snapshotId, "flow.observed", eventTs, {
      event_id: text(row.event_id || ""),
      client,
      channel,
      destination,
      route,
      confidence: rowConfidence,
      client_ip: text(row.client_ip || row.ip || ""),
      destination_ip: destinationIp(row),
      destination_port: text(row.destination_port || row.port || ""),
      dns_qname: dnsQname,
      dns_answer_ip: text(row.dns_answer_ip || row.answer_ip || ""),
      sni: text(row.sni || ""),
      outbound: text(row.sing_box_outbound || row.outbound || outboundFor(row)),
      matched_rule: text(row.matched_rule || row.rule || row.rule_name || row.catalog_rule || ""),
      rule_set: text(row.rule_set || ""),
      egress_ip: visibleIp(row),
      egress_asn: text(row.egress_asn || row.asn || ""),
      egress_country: text(row.egress_country || row.country || ""),
      source_log: text(rawRefs[0]?.source_log || rawRefs[0]?.source || ""),
      timing,
      summary: `${client || "client"} -> ${destination || "destination"} via ${route}`,
      raw: row,
    });
    insertRouteDecision(db, snapshotId, eventTs, {
      event_id: text(row.event_id || ""),
      client,
      channel,
      destination,
      route,
      outbound: text(row.sing_box_outbound || row.outbound || outboundFor(row)),
      matched_rule: text(row.matched_rule || row.rule || row.rule_name || row.catalog_rule || ""),
      visible_ip: visibleIp(row),
      client_ip: text(row.client_ip || row.ip || ""),
      destination_ip: destinationIp(row),
      destination_port: text(row.destination_port || row.port || ""),
      dns_qname: dnsQname,
      dns_answer_ip: text(row.dns_answer_ip || row.answer_ip || ""),
      sni: text(row.sni || ""),
      rule_set: text(row.rule_set || ""),
      egress_asn: text(row.egress_asn || row.asn || ""),
      egress_country: text(row.egress_country || row.country || ""),
      source_log: text(rawRefs[0]?.source_log || rawRefs[0]?.source || ""),
      timing,
      confidence: rowConfidence,
      raw: row,
    });
  }

  for (const row of payload.routing_mistakes || []) {
    insertAlert(db, snapshotId, type, collectedAt, {
      severity: text(row.severity || "warning").toLowerCase(),
      title: text(row.kind || "routing review"),
      status: "WARN",
      confidence: confidence(row.confidence, "estimated"),
      evidence: text(row.destination || row.evidence || ""),
      raw: row,
    });
  }
}

function insertAlert(db, snapshotId, type, collectedAt, row) {
  writeStatement(db, `
    insert into normalized_alerts(snapshot_id, snapshot_type, collected_at, severity, title, status, confidence, evidence, raw_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshotId,
    type,
    collectedAt,
    row.severity,
    row.title,
    row.status,
    row.confidence,
    row.evidence,
    json(row.raw)
  );
}

function insertEvent(db, snapshotId, eventType, occurredAt, row) {
  const timing = row.timing || timestampContract(row.raw || row, occurredAt);
  writeStatement(db, `
    insert or ignore into events(snapshot_id, event_type, occurred_at, event_ts_utc, observed_at_utc, display_ts_utc, time_precision, client, channel, destination, route, confidence, summary, event_id, client_ip, destination_ip, destination_port, dns_qname, dns_answer_ip, sni, outbound, matched_rule, rule_set, egress_ip, egress_asn, egress_country, source_log, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshotId,
    eventType,
    occurredAt,
    timing.eventTsUtc,
    timing.observedAtUtc,
    timing.displayTsUtc,
    timing.timePrecision,
    row.client || "",
    row.channel || "Unknown",
    row.destination || "",
    row.route || "Unknown",
    row.confidence || "unknown",
    row.summary || "",
    row.event_id || "",
    row.client_ip || "",
    row.destination_ip || "",
    row.destination_port || "",
    row.dns_qname || "",
    row.dns_answer_ip || "",
    row.sni || "",
    row.outbound || "",
    row.matched_rule || "",
    row.rule_set || "",
    row.egress_ip || "",
    row.egress_asn || "",
    row.egress_country || "",
    row.source_log || "",
    json(row.raw || row)
  );
}

function insertRouteDecision(db, snapshotId, occurredAt, row) {
  const timing = row.timing || timestampContract(row.raw || row, occurredAt);
  writeStatement(db, `
    insert or ignore into route_decisions(snapshot_id, occurred_at, event_ts_utc, observed_at_utc, display_ts_utc, time_precision, client, channel, destination, route, outbound, matched_rule, visible_ip, event_id, client_ip, destination_ip, destination_port, dns_qname, dns_answer_ip, sni, rule_set, egress_asn, egress_country, source_log, confidence, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshotId,
    occurredAt,
    timing.eventTsUtc,
    timing.observedAtUtc,
    timing.displayTsUtc,
    timing.timePrecision,
    row.client || "",
    row.channel || "Unknown",
    row.destination || "",
    row.route || "Unknown",
    row.outbound || "",
    row.matched_rule || "",
    row.visible_ip || "",
    row.event_id || "",
    row.client_ip || "",
    row.destination_ip || "",
    row.destination_port || "",
    row.dns_qname || "",
    row.dns_answer_ip || "",
    row.sni || "",
    row.rule_set || "",
    row.egress_asn || "",
    row.egress_country || "",
    row.source_log || "",
    row.confidence || "unknown",
    json(row.raw || row)
  );
}

// Used by the collector for shared snapshot and event projections.
export {
  FLOW_TIME, SESSION_TIME, json, confidence, text, number, parseJson, lower, inferChannel,
  routeFromTraffic, destinationIp, eventTimestamp, timestampContract, aggregateTotalBytes,
  signedByteSplit, flowTrafficClass, intendedRoute, routeStatus, dnsStatus, dnsTsSource,
  buildInventoryNetworkHints, resolveOperatorClient, readModelSourceVersion,
  compactSourceVersion, matchDomainSuffix, buildCatalogMatcher, identityKey, catalogMatchFor,
  catalogStatus, routeForDns, routeFromSplit, normalizeTrafficFacts, normalizeTraffic,
  insertAlert, insertEvent, insertRouteDecision,
};
