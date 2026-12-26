import { isIP } from "node:net";
import { addAppEvidence, splitAppEvidence } from "./app-evidence.mjs";
import { classifyAppFamily, isObservedClientApp } from "./app-family.mjs";
import {
  attributionEligibility, decorateAttributionEligibility, isAggregateResidualLabel, isAttributableSiteRow, isDomainLikeLabel,
  isInternalGhostRouteRow, isIpOnlyAttributionLabel, isRawSourceCounter, isServiceEvidenceRow, isUsefulCoarseAttribution,
} from "./attribution-eligibility.mjs";
import { dashboardDestinationName, rankAppFamilyEvidence } from "./dashboard-analytics.mjs";
import { isPrimaryTrafficDestinationLabel, trafficDisplayDestination } from "./traffic-window.mjs";
import { trafficClassFor } from "./traffic-classification.mjs";
import { appByteQuality } from "./traffic-ranking.mjs";

export function normalizedRouteValue(value) {
  const route = String(value || "").trim().toLowerCase();
  if (route === "vps") return "VPS";
  if (route === "direct") return "Direct";
  if (route === "mixed") return "Mixed";
  return "Unknown";
}

export function isDomainLikeValue(value) {
  const text = String(value || "").trim();
  return Boolean(text)
    && text.includes(".")
    && !/^(\d{1,3}\.){3}\d{1,3}$/.test(text)
    && !/^[0-9a-f:.]+$/i.test(text)
    && !text.includes(" ");
}

export function isPseudoDestinationValue(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return true;
  return ["n/a", "not observed", "unknown", "unknown destination", "client", "home reality ingress"].includes(text)
    || text.endsWith(" ingress")
    || text.includes(" ingress ")
    || text.includes(" relay");
}

function dnsEvidenceLatest(row) {
  return String(row.latest || row.event_ts || row.display_ts_utc || row.event_ts_utc || row.observed_at_utc || row.collected_at || row.updated_at_utc || "");
}

function dnsEvidenceCount(row) {
  const parsed = Number(row.count || row.query_count || row.total || row.rows || 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function normalizeAppEvidenceSource(app, row) {
  if (app.app_source !== "app_family_catalog") return app;
  return {
    ...app,
    app_source: row.dns_link_confidence || row.dns_status === "linked" ? "dns_linked" : "dns_exact",
  };
}

function withAppFamily(row) {
  if (row.app_evidence) return { ...row, ...row.app_evidence };
  const domain = String(row.domain || row.dns_qname || row.destination || row.destination_key || row.destination_label || "").trim();
  const app = normalizeAppEvidenceSource(classifyAppFamily({
    ...row,
    domain,
    dns_qname: domain || row.dns_qname,
    destination: domain || row.destination,
  }), row);
  const trafficClass = row.traffic_class || trafficClassFor({
    ...row,
    domain,
    dns_qname: domain || row.dns_qname,
    destination: domain || row.destination,
    confidence: row.confidence || "dns-interest",
  });
  return { ...row, ...app, traffic_class: trafficClass, trafficClass };
}

export function aggregateClientDnsEvidenceRows(rows, limit = 200) {
  const grouped = new Map();
  for (const row of rows) {
    const domain = String(row.domain || row.qname || row.dns_qname || row.query || row.destination || "").trim();
    if (!domain || domain === "n/a") continue;
    const key = domain.toLowerCase();
    const latest = dnsEvidenceLatest(row);
    const current = grouped.get(key) || {
      domain,
      dns_qname: domain,
      client_key: row.client_key || "",
      client_label: row.client_label || row.client || "",
      client: row.client || row.client_label || "",
      client_ip: row.client_ip || "",
      device_key: row.device_key || "",
      count: 0,
      latest,
      routes: new Set(),
      catalogStatuses: new Set(),
      confidences: new Set(),
      trafficClasses: new Set(),
      rows: [],
    };
    current.count += dnsEvidenceCount(row);
    current.rows.push(row);
    if (!current.client_key && row.client_key) current.client_key = row.client_key;
    if (!current.client_label && (row.client_label || row.client)) current.client_label = row.client_label || row.client;
    if (!current.client && (row.client || row.client_label)) current.client = row.client || row.client_label;
    if (!current.client_ip && row.client_ip) current.client_ip = row.client_ip;
    if (!current.device_key && row.device_key) current.device_key = row.device_key;
    if (latest && (!current.latest || Date.parse(latest) > Date.parse(current.latest))) current.latest = latest;
    if (row.route) current.routes.add(normalizedRouteValue(row.route));
    if (row.catalog_status) current.catalogStatuses.add(String(row.catalog_status));
    if (row.confidence) current.confidences.add(String(row.confidence));
    const trafficClass = row.traffic_class || trafficClassFor({
      ...row,
      domain,
      dns_qname: domain,
      destination: domain,
      confidence: row.confidence || "dns-interest",
    });
    if (trafficClass) current.trafficClasses.add(String(trafficClass));
    grouped.set(key, current);
  }
  return Array.from(grouped.values())
    .sort((a, b) => b.count - a.count || Date.parse(b.latest) - Date.parse(a.latest) || a.domain.localeCompare(b.domain))
    .slice(0, Math.max(1, Number(limit || 200)))
    .map((row) => {
      const catalogStatuses = Array.from(row.catalogStatuses);
      const confidences = Array.from(row.confidences);
      const trafficClasses = Array.from(row.trafficClasses);
      return withAppFamily({
        domain: row.domain,
        dns_qname: row.domain,
        client_key: row.client_key,
        client_label: row.client_label,
        client: row.client,
        client_ip: row.client_ip,
        device_key: row.device_key,
        count: row.count,
        latest: row.latest,
        event_ts: row.latest,
        route: routeFromSet(row.routes),
        catalog_status: catalogStatuses.length === 1 ? catalogStatuses[0] : catalogStatuses.length > 1 ? "mixed" : "unknown",
        confidence: confidences.includes("exact") ? "exact" : confidences[0] || "dns-interest",
        traffic_class: trafficClasses.length === 1 ? trafficClasses[0] : trafficClasses.length > 1 ? "mixed" : "client",
        rows: row.rows,
      });
    });
}

function normalizedSiteKey(value) {
  return String(value || "").trim().toLowerCase();
}

function siteEvidenceBytes(row) {
  return Number(row.effective_bytes || row.bytes || row.total_bytes || 0);
}

function isIpOnlyDestinationValue(value) {
  const text = String(value || "").trim().toLowerCase();
  return !text
    || text === "ip-only destination"
    || text.includes("ip-only destination")
    || text.includes("ip only")
    || /^(\d{1,3}\.){3}\d{1,3}$/.test(text)
    || /^[0-9a-f:.]+$/i.test(text);
}

function coarseSiteLabel(row) {
  if (!isUsefulCoarseAttribution(row)) return "";
  const provider = String(row.provider || "").trim();
  const category = String(row.category || row.dns_category || "").trim();
  const unusable = new Set(["unknown", "unknown_provider", "unknown_domain", "unclassified", "ip-only", "ip only", "unknown ip", "unknown ip only"]);
  if (provider && !unusable.has(provider.toLowerCase())) return provider;
  if (category && !unusable.has(category.toLowerCase().replace(/[_.-]+/g, " "))) return category.replace(/[_.-]+/g, " ");
  return "";
}

function byteSiteLabel(row) {
  if (isInternalGhostRouteRow(row)) return "";
  for (const value of [row.domain, row.dns_qname, row.sni, row.destination_key, row.destination_label, row.destination]) {
    if (isDomainLikeValue(value)) return String(value).trim().toLowerCase();
  }
  if (!isIpOnlyDestinationValue(row.destination_key) && !isIpOnlyDestinationValue(row.destination_label || row.destination)) {
    const label = String(row.destination_label || row.destination_key || row.destination || "").trim();
    if (label && !isPseudoDestinationValue(label) && !isAggregateResidualLabel(label) && !isIpOnlyAttributionLabel(label)) return label;
  }
  return coarseSiteLabel(row);
}

function clientFacingDnsEvidenceRows(rows, includeService = false) {
  return rows.filter((row) => {
    const domain = String(row.domain || row.dns_qname || "").trim();
    if (!domain || !isDomainLikeValue(domain)) return false;
    if (includeService) return true;
    const trafficClass = row.traffic_class || trafficClassFor({
      ...row,
      domain,
      dns_qname: domain,
      destination: domain,
      confidence: row.confidence || "dns-interest",
    });
    return trafficClass !== "service_background";
  });
}

function makeSiteEvidenceRow(base) {
  const domain = String(base.domain || base.dns_qname || "").trim().toLowerCase();
  const label = String(base.url_label).trim();
  const app = withAppFamily({
    ...base,
    domain,
    dns_qname: base.connection_host ? "" : domain || base.dns_qname,
    destination: domain || label,
    category: base.category || base.dns_category,
    provider: base.provider,
  });
  return decorateAttributionEligibility({
    ...app,
    domain,
    url_label: label,
    label,
    destination: label,
    destinationLabel: label,
    bytes: base.effective_bytes,
    total_bytes: base.effective_bytes,
    latest: base.latest || base.last_seen_utc || base.collected_at || "",
  });
}

function mergeSiteEvidenceRows(rows, limit = 200) {
  const grouped = new Map();
  for (const row of rows) {
    const label = row.domain || row.url_label;
    const key = JSON.stringify([normalizedSiteKey(label), row.app_evidence?.app_source, row.app_evidence?.app_family]);
    const current = grouped.get(key) || {
      ...row,
      effective_bytes: 0,
      bytes: 0,
      total_bytes: 0,
      factual_bytes: 0,
      inferred_bytes: 0,
      via_vps_bytes: 0,
      direct_bytes: 0,
      unknown_bytes: 0,
      dns_queries: 0,
      flows: 0,
      routes: new Set(),
      attributionSources: new Set(),
      confidences: new Set(),
    };
    const effective = row.effective_bytes;
    current.effective_bytes += effective;
    current.bytes += effective;
    current.total_bytes += effective;
    current.factual_bytes += Number(row.factual_bytes || 0);
    current.inferred_bytes += Number(row.inferred_bytes || 0);
    current.via_vps_bytes += Number(row.via_vps_bytes || 0);
    current.direct_bytes += Number(row.direct_bytes || 0);
    current.unknown_bytes += Number(row.unknown_bytes || Math.max(0, effective - Number(row.via_vps_bytes || 0) - Number(row.direct_bytes || 0)));
    // Every matching lane references the same device/domain DNS total.
    current.dns_queries = Math.max(current.dns_queries, Number(row.dns_queries || row.count || 0));
    current.flows += Number(row.flows || row.connections || 0);
    if (row.route) current.routes.add(String(row.route));
    current.attributionSources.add(row.attribution_source);
    current.confidences.add(row.byte_confidence);
    if (row.latest > current.latest) current.latest = row.latest;
    grouped.set(key, current);
  }
  return Array.from(grouped.values())
    .sort((a, b) => b.effective_bytes - a.effective_bytes || b.dns_queries - a.dns_queries || Date.parse(b.latest) - Date.parse(a.latest))
    .slice(0, limit)
    .map(({ routes, attributionSources, confidences, ...row }, idx) => ({
      ...row,
      rank: idx + 1,
      route: routeFromSet(routes),
      attribution_source: attributionSources.has("byte_exact") ? "byte_exact" : row.attribution_source,
      byte_confidence: confidences.has("factual") ? "factual" : "estimated",
    }));
}

export function groupDestinationLanes(clientKey, rows) {
  const grouped = new Map();
  for (const row of rows) {
    const key = [row.destination_key, row.route, row.confidence, row.traffic_class, row.traffic_lane, row.dns_category, row.decision_hint].join("|");
    const current = grouped.get(key) || {
      client_key: clientKey,
      client_label: row.client_label || clientKey,
      channel: row.channel || "",
      destination: row.destination_label || row.destination_key,
      destination_key: row.destination_key,
      destination_label: row.destination_label || row.destination_key,
      route: row.route || "Unknown",
      confidence: row.confidence || "unknown",
      traffic_class: row.traffic_class || "unclassified",
      traffic_lane: row.traffic_lane || "unknown_review",
      dns_category: row.dns_category || "unknown_domain",
      decision_hint: row.decision_hint || "monitor",
      category: row.category || "unknown",
      provider: row.provider || "",
      enrichment_status: row.enrichment_status || "missing",
      bytes: 0,
      total_bytes: 0,
      via_vps_bytes: 0,
      direct_bytes: 0,
      unknown_bytes: 0,
      flows: 0,
      last_seen_utc: row.last_seen_utc || "",
    };
    addAppEvidence(current, row);
    current.bytes += Number(row.bytes || 0);
    current.total_bytes += Number(row.bytes || 0);
    current.via_vps_bytes += Number(row.via_vps_bytes || 0);
    current.direct_bytes += Number(row.direct_bytes || 0);
    current.unknown_bytes += Number(row.unknown_bytes || 0);
    current.flows += Number(row.flows || 0);
    if (String(row.last_seen_utc || "") > String(current.last_seen_utc || "")) current.last_seen_utc = row.last_seen_utc;
    grouped.set(key, current);
  }
  return Array.from(grouped.values()).flatMap(splitAppEvidence).sort((a, b) => b.bytes - a.bytes);
}

export function measuredDestinations(laneRows) {
  let sampledBytes = 0;
  const rows = [];
  for (const row of laneRows) {
    if (!["observed", "exact"].includes(row.confidence) || !Number.isSafeInteger(row.bytes) || row.bytes <= 0 ||
        isInternalGhostRouteRow(row) || isRawSourceCounter(row)) continue;
    const destination = String(row.destination_key || "").trim();
    const ip = isIP(destination);
    if (!ip && !isDomainLikeLabel(destination)) continue;
    sampledBytes += row.bytes;
    const consensus = row.app_source === "dns_consensus";
    if (ip && !consensus) continue;
    rows.push(withAppFamily({ ...row, domain: consensus ? "" : destination, factual_bytes: row.bytes }));
  }
  return { rows, sampledBytes };
}

export function clientSiteEvidence(byteRows, queries, { includeService = false, targetBytes = 0, limit = Infinity } = {}) {
  const dnsRows = clientFacingDnsEvidenceRows(queries, includeService);
  const byDomainDns = new Map(dnsRows.map((row) => [normalizedSiteKey(row.domain), row]));
  function* attributedSites() {
    for (const row of byteRows) {
      const label = row.app_source === "dns_consensus" ? row.destination_key : byteSiteLabel(row);
      if (!label) continue;
      const source = row.app_evidence?.app_source || (isDomainLikeValue(label)
        ? "byte_exact"
        : row.provider ? "provider_hint" : row.category || row.dns_category ? "category_hint" : "");
      if (!source) continue;
      const homeRealityEstimated = String(row.channel || "").includes("Home Reality") && String(row.confidence || "").toLowerCase() === "estimated";
      const dns = homeRealityEstimated || row.app_evidence ? undefined : byDomainDns.get(normalizedSiteKey(label));
      const bytes = Number(row.bytes || row.total_bytes || 0);
      const site = makeSiteEvidenceRow({
        ...row,
        domain: isDomainLikeValue(label) ? label : "",
        url_label: label,
        effective_bytes: bytes,
        factual_bytes: homeRealityEstimated ? 0 : bytes,
        inferred_bytes: homeRealityEstimated ? bytes : 0,
        dns_queries: Number(dns?.count || 0),
        latest: row.last_seen_utc || dns?.latest || "",
        attribution_source: source,
        byte_confidence: homeRealityEstimated ? "estimated" : source === "byte_exact" || row.app_evidence ? "factual" : "estimated",
      });
      if (isAttributableSiteRow(site, { includeService }) ||
          (site.app_source === "dns_consensus" && !site.excluded_from_app_attribution)) yield site;
    }
  }
  // Group every destination of a selected device before ranking its applications.
  // DNS queries are interest evidence, never weights for transferred bytes.
  const evidence = mergeSiteEvidenceRows(attributedSites(), limit);
  const observed = evidence.reduce((sum, row) => sum + siteEvidenceBytes(row), 0);
  const residual = Math.max(0, targetBytes - observed);
  if (residual > 0) evidence.push(makeSiteEvidenceRow({
    url_label: "Other / uncategorized", effective_bytes: residual,
    factual_bytes: 0, inferred_bytes: 0, dns_queries: 0,
    via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: residual,
    attribution_source: "aggregate_residual", byte_confidence: "residual",
    confidence: "unknown",
  }));
  return evidence.sort((a, b) => siteEvidenceBytes(b) - siteEvidenceBytes(a))
    .map((row, idx) => ({ ...row, rank: idx + 1,
      accounting_conflict: observed > targetBytes && targetBytes > 0 }));
}

// The input is an iterable. Only retain per-family accumulators while each
// client's complete set of sites is consumed.
export function appFamilySummary(siteRows) {
  const grouped = new Map();
  let totalBytes = 0;
  let namedBytes = 0;
  for (const row of siteRows) {
    const bytes = siteEvidenceBytes(row);
    if (bytes <= 0) continue;
    const residual = row.attribution_source === "aggregate_residual";
    // Keep ineligible evidence in the denominator, separate from a named
    // family even when its vendor matches a confirmed row in the same window.
    const matched = !residual && !isServiceEvidenceRow(row) && isObservedClientApp(row.domain, row);
    const family = matched ? row.app_family : "Other / uncategorized";
    totalBytes += bytes;
    if (matched) namedBytes += bytes;
    const key = residual ? `${family}:residual` : family;
    const current = grouped.get(key) || {
      ...row,
      app_family: family,
      label: family,
      destinationLabel: family,
      app_category: matched ? row.app_category : "uncategorized",
      traffic_role: matched ? row.traffic_role : "unknown",
      bytes: 0,
      total_bytes: 0,
      effective_bytes: 0,
      factual_bytes: 0,
      inferred_bytes: 0,
      residual_bytes: 0,
      via_vps_bytes: 0,
      direct_bytes: 0,
      unknown_bytes: 0,
      flows: 0,
      dns_queries: 0,
      clients: new Set(),
      routes: new Set(),
      sample_domains: new Set(),
      attributionSources: new Set(),
      confidence: "estimated",
      app_source: row.attribution_source || row.app_source || "dns_inferred",
      app_confidence: matched ? row.app_confidence : "unknown",
      matched_pattern: matched ? row.matched_pattern : "",
      provider: row.provider || "",
      category: row.category || row.dns_category || "",
    };
    current.bytes += bytes;
    current.total_bytes += bytes;
    current.effective_bytes += bytes;
    current.factual_bytes += Number(row.factual_bytes || 0);
    current.inferred_bytes += Number(row.inferred_bytes || 0);
    if (residual) current.residual_bytes += bytes;
    current.via_vps_bytes += Number(row.via_vps_bytes || 0);
    current.direct_bytes += Number(row.direct_bytes || 0);
    current.unknown_bytes += Number(row.unknown_bytes || Math.max(0, bytes - Number(row.via_vps_bytes || 0) - Number(row.direct_bytes || 0)));
    current.flows += Number(row.flows || row.connections || 0);
    current.dns_queries += Number(row.dns_queries || row.count || 0);
    if (row.client_key || row.client_label || row.client) current.clients.add(String(row.client_key || row.client_label || row.client));
    if (row.route) current.routes.add(String(row.route));
    const sample = row.domain || row.url_label || row.label;
    if (sample && !residual && row.app_source !== "dns_consensus" && current.sample_domains.size < 6) {
      current.sample_domains.add(String(sample));
    }
    if (matched && row.app_evidence && row.app_confidence === "medium") current.app_confidence = "medium";
    if (row.attribution_source) current.attributionSources.add(String(row.attribution_source));
    if (!current.provider && row.provider) current.provider = row.provider;
    if (!current.category && (row.category || row.dns_category)) current.category = row.category || row.dns_category;
    grouped.set(key, current);
  }
  const rows = Array.from(grouped.values())
    .sort((a, b) => b.effective_bytes - a.effective_bytes || b.dns_queries - a.dns_queries)
    .map((row, idx) => ({
      ...row,
      rank: idx + 1,
      label: row.app_family,
      destinationLabel: row.app_family,
      client_count: row.clients.size,
      route: routeFromSet(row.routes),
      sample_domains: Array.from(row.sample_domains),
      app_source: Array.from(row.attributionSources)[0] || row.app_source,
      app_confidence: row.residual_bytes > 0 ? "unknown" : row.app_confidence,
      byte_confidence: appByteQuality(row),
      confidence: appByteQuality(row),
    }));
  return { rows, totalBytes, namedBytes };
}

const dashboardNonDestinations = new Set([
  "client",
  "no site evidence",
  "encrypted ingress traffic",
  "n/a",
  "unknown",
  "unknown ip",
  "unknown ip only",
  "ip only",
  "ip-only destination",
  "unknown destination",
  "traffic without site attribution",
  "other / uncategorized",
]);

function dashboardRouteSplit(row) {
  const bytes = siteEvidenceBytes(row);
  const viaVps = Number(row.via_vps_bytes || row.viaVpsBytes || (row.route === "VPS" ? bytes : 0));
  const direct = Number(row.direct_bytes || row.directBytes || (row.route === "Direct" ? bytes : 0));
  const unknown = Math.max(0, bytes - viaVps - direct);
  return { viaVps, direct, unknown };
}

function routeFromSet(routes) {
  if (!routes.size) return "Unknown";
  return routes.size === 1 ? routes.values().next().value : "Mixed";
}

function dashboardDestinationSection(row) {
  const trafficClass = String(row.trafficClass || row.traffic_class || "").trim();
  const lane = String(row.traffic_lane || row.lane || "").trim();
  if (lane === "service_system" || trafficClass === "service_background") return "service";
  return "client";
}

function dashboardIsServiceEvidenceRow(row) {
  const eligibility = attributionEligibility(row);
  if (eligibility.serviceOnly) return true;
  return dashboardDestinationSection(row) === "service"
    || row.traffic_role === "service_system"
    || row.app_category === "service_system"
    || row.app_family === "Service / system";
}

function dashboardDomainForRow(row) {
  for (const candidate of [row.dns_qname, row.sni, row.domain, row.destination, row.raw?.dns_qname, row.raw?.sni, row.raw?.domain]) {
    if (isDomainLikeValue(candidate)) return String(candidate).trim();
  }
  return "";
}

function hasDashboardEvidenceDestination(row) {
  if (row.accounting_bucket || row.raw?.accounting_bucket) return false;
  if (!isAttributableSiteRow(row, { includeService: true })) return false;
  const label = trafficDisplayDestination(row).trim();
  if (dashboardNonDestinations.has(label.toLowerCase())) return false;
  return isPrimaryTrafficDestinationLabel(label);
}

function dashboardDestinationDetail(row) {
  return row.domains.values().next().value || row.destinationLabel;
}

function addDashboardDestination(grouped, row) {
  const bytes = siteEvidenceBytes(row);
  if (bytes <= 0 || !hasDashboardEvidenceDestination(row)) return;
  const label = trafficDisplayDestination(row).trim();
  const section = dashboardDestinationSection(row);
  const key = `${section}|${label.toLowerCase()}`;
  const current = grouped.get(key) || {
    ...row,
    destinationLabel: label,
    label,
    section,
    bytes: 0,
    total_bytes: 0,
    via_vps_bytes: 0,
    direct_bytes: 0,
    unknown_bytes: 0,
    viaVpsBytes: 0,
    directBytes: 0,
    unknownBytes: 0,
    connections: 0,
    clients: new Set(),
    routes: new Set(),
    domains: new Set(),
  };
  const split = dashboardRouteSplit(row);
  current.bytes += bytes;
  current.total_bytes += bytes;
  current.via_vps_bytes += split.viaVps;
  current.direct_bytes += split.direct;
  current.unknown_bytes += split.unknown;
  current.viaVpsBytes += split.viaVps;
  current.directBytes += split.direct;
  current.unknownBytes += split.unknown;
  current.connections += Number(row.connections || row.flows || 0);
  if (row.client_key || row.client_label || row.client) current.clients.add(String(row.client_key || row.client_label || row.client));
  if (row.route) current.routes.add(String(row.route));
  const domain = dashboardDomainForRow(row);
  if (domain) current.domains.add(domain);
  grouped.set(key, current);
}

function topDashboardDestinations(grouped, limit) {
  return Array.from(grouped.values())
    .sort((a, b) => b.bytes - a.bytes || b.connections - a.connections)
    .slice(0, limit)
    .map((row, idx) => ({
      ...row,
      rank: idx + 1,
      route: routeFromSet(row.routes),
      detail: [
        dashboardDestinationDetail(row),
        row.clients?.size ? `${row.clients.size} client${row.clients.size === 1 ? "" : "s"}` : "",
        row.connections ? `${row.connections} sessions` : "",
      ].filter(Boolean).join(" · "),
    }));
}

// The non-prepared fallback consumes each client once. Aggregate destinations
// as we pass the same client evidence through the Dashboard app ranking.
export function dashboardSiteAnalytics(rows, limit = 10) {
  const clients = new Map();
  const services = new Map();
  function* clientRows() {
    for (const row of rows) {
      if (dashboardIsServiceEvidenceRow(row)) {
        addDashboardDestination(services, row);
      } else {
        if (dashboardDestinationName(row)) addDashboardDestination(clients, row);
        yield row;
      }
    }
  }
  const topAppFamilies = rankAppFamilyEvidence(clientRows(), limit);
  return {
    topDestinations: topDashboardDestinations(clients, limit),
    topAppFamilies,
    serviceBackgroundTraffic: topDashboardDestinations(services, limit),
  };
}
