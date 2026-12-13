import { observedClientLabel } from "./device-attribution.mjs";
import { groupAttributionRows, isPrimaryTrafficDestinationLabel, trafficDisplayDestination } from "./traffic-window.mjs";
import { trafficIntelligenceFor } from "./traffic-classification.mjs";
import { attributionEligibility, isAttributableSiteRow, isDomainLikeLabel } from "./attribution-eligibility.mjs";
import { dashboardDestinationName, rankAppFamilyEvidence, routeByteSplit } from "./dashboard-analytics.mjs";
import { trafficMeasurement } from "./traffic-measurement.mjs";
import { trafficRankingMetrics } from "./traffic-ranking.mjs";

/** @typedef {Record<string, any>} TrafficRow */

// Prepared aggregates use camelCase counters, raw observations use snake_case.
// A measured zero must take precedence over a route label or a stale alias.
function observedRow(row) {
  const split = routeByteSplit({
    ...row,
    bytes: row.bytes ?? row.total_bytes ?? row.totalBytes ?? row.observed_bytes,
    via_vps_bytes: row.via_vps_bytes ?? row.viaVpsBytes,
    direct_bytes: row.direct_bytes ?? row.directBytes,
    unknown_bytes: row.unknown_bytes ?? row.unknownBytes,
  });
  return { ...row, ...split, bytes: split.totalBytes };
}

/** @returns {TrafficRow[]} */
function byVolume(rows) {
  return (rows || [])
    .filter(row => trafficMeasurement(row).bytesMeasured)
    .map(observedRow)
    .filter(row => row.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
}

function trafficClassOf(row) {
  return String(row.trafficClass || row.traffic_class || "").trim();
}

function routeFromRoutes(routes) {
  const clean = Array.from(routes).filter(Boolean);
  if (clean.length === 0) return "Unknown";
  if (clean.length === 1) return clean[0];
  return "Mixed";
}

const dashboardNonDestinations = new Set(["client", "no site evidence", "encrypted ingress traffic", "n/a", "unknown", "unknown ip", "unknown ip only", "ip only", "ip-only destination", "unknown destination", "traffic without site attribution", "other / uncategorized"]);

function domainForRow(row) {
  for (const candidate of [row.dns_qname, row.sni, row.domain, row.destination, row.raw?.dns_qname, row.raw?.sni, row.raw?.domain]) {
    if (isDomainLikeLabel(candidate)) return String(candidate).trim();
  }
  return "";
}

function hasDashboardDestination(row) {
  if (row.accounting_bucket || row.raw?.accounting_bucket) return false;
  if (!isAttributableSiteRow(row, { includeService: true })) return false;
  const label = trafficDisplayDestination(row).trim();
  if (dashboardNonDestinations.has(label.toLowerCase())) return false;
  return isPrimaryTrafficDestinationLabel(label);
}

function laneForRow(row) {
  return String(trafficIntelligenceFor(row).traffic_lane || row.traffic_lane || "unknown_review");
}

function isServiceEvidenceRow(row) {
  return attributionEligibility(row).serviceOnly || laneForRow(row) === "service_system"
    || row.app_family === "Service / system";
}

function isNeedsAttributionRow(row) {
  if (row.bytes <= 0 || row.accounting_bucket || row.raw?.accounting_bucket) return false;
  const label = trafficDisplayDestination(row);
  const trafficClass = trafficClassOf(row);
  const lane = laneForRow(row);
  if (!isPrimaryTrafficDestinationLabel(label)) return true;
  return trafficClass === "unclassified" || lane === "unknown_review";
}

function groupDashboardDestinations(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!hasDashboardDestination(row)) continue;
    const label = trafficDisplayDestination(row);
    const key = label.toLowerCase();
    const current = grouped.get(key) || {
      key, label, destinationLabel: label,
      bytes: 0, viaVpsBytes: 0, directBytes: 0, unknownBytes: 0, connections: 0,
      clients: new Set(), routes: new Set(), domain: "",
    };
    current.bytes += row.bytes;
    current.viaVpsBytes += row.viaVpsBytes;
    current.directBytes += row.directBytes;
    current.unknownBytes += row.unknownBytes;
    current.connections += Number(row.connections || 0);
    if (row.client) current.clients.add(String(row.client));
    if (row.route) current.routes.add(String(row.route));
    current.domain ||= domainForRow(row);
    grouped.set(key, current);
  }
  return [...grouped.values()].map(row => ({
    ...row,
    route: routeFromRoutes(row.routes),
    detail: [
      row.domain || row.label,
      row.clients.size ? `${row.clients.size} client${row.clients.size === 1 ? "" : "s"}` : "",
      row.connections ? `${row.connections} sessions` : "",
    ].filter(Boolean).join(" · "),
  }));
}

function trafficIntelSummary(rows) {
  const summary = {
    client_observed: 0,
    service_system: 0,
    privacy_risk: 0,
    shared_infra: 0,
    unknown_review: 0,
    block_candidate: 0,
    ask_user: 0,
  };
  for (const row of rows) {
    const rowBytes = row.bytes;
    if (rowBytes <= 0) continue;
    const intel = trafficIntelligenceFor(row);
    const lane = String(intel.traffic_lane || "unknown_review");
    if (lane in summary) summary[lane] += rowBytes;
    if (intel.decision_hint === "block_candidate") summary.block_candidate += 1;
    if (intel.decision_hint === "ask_user") summary.ask_user += 1;
  }
  return summary;
}

// Clients use the complete client window, independent of flow samples.
function rankClients(rows, windowBytes) {
  const sorted = byVolume(rows);
  const total = Math.max(windowBytes || 0, sorted.reduce((sum, row) => sum + row.bytes, 0));
  return sorted.slice(0, 5).map((row, index) => ({
    ...row,
    rank: index + 1,
    key: row.key || row.client_key || row.id || row.label,
    label: observedClientLabel(row),
    sharePct: row.sharePct ?? Math.round(100 * row.bytes / total),
    relativePct: 100 * row.bytes / sorted[0].bytes,
  }));
}

/** @returns {TrafficRow[]} */
function rankEvidence(rows, fallback, limit, detailBytes) {
  const prepared = byVolume(rows);
  const visible = (prepared.length ? prepared : byVolume(fallback())).slice(0, limit);
  const metrics = trafficRankingMetrics(visible);
  return visible.map((row, index) => ({
    ...row, rank: index + 1, ...metrics[index],
    // A ranking may contain only a tiny fraction of measured detail.
    // Avoid synthesizing a percentage from just the visible rows.
    sharePct: detailBytes === undefined ? metrics[index].sharePct
      : detailBytes > 0 ? 100 * row.bytes / detailBytes : null,
  }));
}

export function dashboardRankings(model, detailBytes = null) {
  const analytics = model.dashboardAnalytics || {};
  const flows = byVolume(model.flows);
  const clientRows = [];
  const serviceRows = [];
  for (const row of flows) (isServiceEvidenceRow(row) ? serviceRows : clientRows).push(row);
  return {
    inventoryTopClients: rankClients(analytics.topClients?.length ? analytics.topClients : model.devices,
      analytics.trafficReconciliation?.clientEvidenceBytes),
    topDestinations: rankEvidence(analytics.topDestinations, () => groupDashboardDestinations(clientRows.filter(dashboardDestinationName)), 10, detailBytes),
    topApps: rankEvidence(analytics.topAppFamilies, () => rankAppFamilyEvidence(clientRows, 5), 5, detailBytes),
    serviceTraffic: rankEvidence(analytics.serviceBackgroundTraffic, () => groupDashboardDestinations(serviceRows), 10),
    needsAttribution: groupAttributionRows(flows.filter(isNeedsAttributionRow), 10),
    latestDecisions: clientRows.filter(hasDashboardDestination).slice(0, 10),
    intelligenceSummary: analytics.intelligenceSummary || trafficIntelSummary(flows),
  };
}

// A weekly/monthly aggregate carries the last activity timestamp for the
// whole window. It cannot provide hourly measurements for today's chart.
export function dashboardTodayPoints(model, filters, readDashboard) {
  const today = !filters.period || filters.period === "today"
    ? model
    : readDashboard({ period: "today", trafficClass: filters.trafficClass || "all" });
  return today.dashboardAnalytics?.trafficToday?.points || [];
}

/** @param {{ channel: string, bytes: number }[]} rows */
export function dashboardChannels(rows) {
  const total = rows.length ? rows.reduce((sum, row) => sum + row.bytes, 0) : null;
  const peak = Math.max(1, ...rows.map(row => row.bytes));
  let offset = 0;
  const parts = rows.map(row => {
    const share = total ? 100 * row.bytes / total : 0;
    const part = { ...row, share, offset, relativePct: 100 * row.bytes / peak };
    offset += share;
    return part;
  });
  return { total, parts };
}
