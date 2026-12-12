import { ConsoleShell } from "@/components/ConsoleShell";
import { ArrowUpRight, MonitorSmartphone } from "lucide-react";
import {
  bytes,
  ChannelBadge,
  ConfidenceBadge,
  ConfidenceHelp,
  EmptyState,
  MetricCard,
  Pagination,
  RawEvidence,
  RouteBadge,
  routeFromBytes,
  SplitBars,
  StatusBadge,
  timeWithMillis,
} from "@/components/Widgets";
import {
  listClientDomainBreakdown,
  listClientActivity,
  listClientDestinationsByLane,
  listClientSiteEvidence,
  listClientInventory,
  listClientLaneSummary,
  listAlarmEvents,
  listRouteEvidenceDefects,
} from "@/lib/server/selectors/clients";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { boundedPageSize, isMobileRequest } from "@/lib/server/mobile";
import { trafficDisplayDestination } from "@/lib/traffic-window.mjs";
import { composePopularSiteRows, counterFallbackRows, counterOnlyRows, groupPopularSites, siteBytes } from "@/lib/client-popular-sites.mjs";

function scalar(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function clientTokens(client?: Record<string, any>) {
  return [client?.client_key, client?.client_label, client?.device_key, client?.device_label, client?.label, client?.id, client?.ip, client?.client_ip, client?.profile, client?.client, ...(client?.aliases || []), ...(client?.observed_aliases || []), ...(client?.observed_identities || [])].filter(Boolean).map(String);
}

function normalizeToken(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

function selectedClientValue(client?: Record<string, any>) {
  return client?.id || client?.device_key || client?.label || client?.client_key || client?.client_label || client?.device_label || "";
}

function matchesClientFilter(client: Record<string, any>, value?: string) {
  const target = normalizeToken(value);
  return Boolean(target) && clientTokens(client).some((token) => normalizeToken(token) === target);
}

function isIpLiteral(value: unknown) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(String(value || "").trim());
}

function inventoryDeviceLabel(row: Record<string, any>) {
  if (row.client_attributed === false || row.attribution_state === "needs_attribution") return row.label || "Unknown LAN device";
  return row.device_label || row.label || row.id;
}

function hourLabel(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(11, 13);
  return new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", hour12: false }).format(date);
}

function ClientActivityChart({ rows }: { rows: Array<Record<string, any>> }) {
  if (rows.length === 0) return <EmptyState title="No client activity history" />;
  const max = Math.max(...rows.map((row) => Number(row.bytes || 0)), 1);
  const width = 360;
  const height = 136;
  const padX = 18;
  const padY = 14;
  const step = rows.length > 1 ? (width - padX * 2) / (rows.length - 1) : 0;
  const points = rows.map((row, idx) => {
    const x = rows.length > 1 ? padX + idx * step : width - padX;
    const y = height - padY - (Number(row.bytes || 0) / max) * (height - padY * 2);
    return { x, y, row };
  });
  const line = points.map((point) => `${point.x},${point.y}`).join(" ");
  const area = `${padX},${height - padY} ${line} ${points[points.length - 1].x},${height - padY}`;
  return (
    <div className="client-activity-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Client hourly traffic">
        <polygon points={area} />
        <polyline points={line} />
        {points.map((point, idx) => (
          <circle key={idx} cx={point.x} cy={point.y} r="3.5">
            <title>{hourLabel(point.row.hour_key)}h · {bytes(point.row.bytes)}</title>
          </circle>
        ))}
      </svg>
      <div className="chart-axis">
        {rows.map((row) => <span key={row.hour_key}>{hourLabel(row.hour_key)}h</span>)}
      </div>
      <div className="detail-list chart-breakdown">
        {rows.slice(-5).reverse().map((row) => (
          <div className="detail-row" key={row.hour_key}>
            <span>{hourLabel(row.hour_key)}h {row.mode === "snapshot" ? "snapshot total" : "delta"}</span>
            <strong>{bytes(row.bytes || 0)} <RouteBadge value={row.route} /></strong>
          </div>
        ))}
      </div>
    </div>
  );
}

const laneTabs = [
  { value: "all", label: "All" },
  { value: "client_observed", label: "Client" },
  { value: "service_system", label: "Service/system" },
  { value: "privacy_risk", label: "Analytics/trackers" },
  { value: "shared_infra", label: "CDN/shared" },
  { value: "unknown_review", label: "Unknown/review" },
];

function title(value?: string) {
  return String(value || "unknown").replace(/_/g, " ");
}

function reviewActionLabel(value?: string) {
  const action = String(value || "manual_review");
  if (action === "add_registry_alias") return "Add registry alias";
  if (action === "keep_diagnostic") return "Keep diagnostic";
  if (action === "collapse_service") return "Collapse service";
  if (action === "hide_stale") return "Hide stale";
  return title(action);
}

function summarizeLaneRows(rows: Array<Record<string, any>>) {
  const summary: Record<string, Record<string, any>> = {};
  for (const tab of laneTabs) {
    summary[tab.value] = { bytes: 0, flows: 0, destinations: 0, decisionHints: new Map<string, number>() };
  }
  const hasAllRow = rows.some((row) => String(row.traffic_lane || "") === "all");
  for (const row of rows) {
    const lane = String(row.traffic_lane || "unknown_review");
    const target = summary[lane] || (summary[lane] = { bytes: 0, flows: 0, destinations: 0, decisionHints: new Map<string, number>() });
    const rowBytes = Number(row.bytes || row.total_bytes || 0);
    target.bytes += rowBytes;
    target.flows += Number(row.flows || 0);
    target.destinations += Number(row.destinations_count || 0);
    const hint = String(row.decision_hint || "monitor");
    target.decisionHints.set(hint, (target.decisionHints.get(hint) || 0) + Number(row.flows || 1));
    if (lane !== "all" && !hasAllRow) {
      summary.all.bytes += rowBytes;
      summary.all.flows += Number(row.flows || 0);
      summary.all.destinations += Number(row.destinations_count || 0);
    }
  }
  return summary;
}

function reconcileLaneSummary(summary: Record<string, Record<string, any>>, selected: Record<string, any> | undefined) {
  const total = siteBytes(selected || {});
  if (!selected || total <= 0) return summary;
  const all = summary.all || (summary.all = { bytes: 0, flows: 0, destinations: 0, decisionHints: new Map<string, number>() });
  if (Number(all.bytes || 0) >= total) return summary;
  all.bytes = total;
  all.flows = Math.max(Number(all.flows || 0), Number(selected.flows || selected.connections || selected.snapshot_samples || 0));
  all.destinations = Math.max(Number(all.destinations || 0), Number(selected.destinations_count || 0));
  all.reconciled = true;
  all.reconciliationLabel = "window total reconciled";
  return summary;
}

function evidenceSummary(rows: Array<Record<string, any>>, totalBytes: number) {
  const result = { proven: 0, counter: 0, intent: 0, mismatch: 0, unknown: 0 };
  for (const row of rows) {
    const value = Number(row.bytes || row.total_bytes || 0);
    const evidence = String(row.route_evidence || row.route_verification || "");
    if (evidence.includes("counter") || evidence.includes("allocated")) result.counter += value;
    else if (evidence.includes("intent")) result.intent += value;
    else if (evidence.includes("mismatch")) result.mismatch += value;
    else if (evidence.includes("unknown")) result.unknown += value;
  }
  result.proven = Math.max(0, totalBytes - result.counter - result.intent - result.mismatch - result.unknown);
  return result;
}

function compactClientEvidence(row?: Record<string, any>) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    client_key: row.client_key,
    device_key: row.device_key,
    channel: row.channel,
    total_bytes: row.total_bytes,
    via_vps_bytes: row.via_vps_bytes,
    direct_bytes: row.direct_bytes,
    unknown_bytes: row.unknown_bytes,
    route: row.route || routeFromBytes(row),
    confidence: row.confidence,
    traffic_window_active: row.traffic_window_active,
    review_state: row.review_state,
    suggested_action: row.suggested_action,
    observed_aliases: (row.observed_aliases || row.aliases || []).slice(0, 8),
  };
}

function compactTrafficEvidence(row: Record<string, any>) {
  return {
    client_key: row.client_key,
    traffic_lane: row.traffic_lane,
    destination: trafficDisplayDestination(row),
    route: row.route || routeFromBytes(row),
    bytes: row.bytes || row.total_bytes || 0,
    flows: row.flows || row.connections || 0,
    confidence: row.confidence,
    decision_hint: row.decision_hint,
    evidence: row.route_evidence || row.route_verification || row.evidence_level,
  };
}

function compactAlertEvidence(row: Record<string, any>) {
  return {
    title: row.title,
    severity: row.severity,
    status: row.status,
    domain: row.domain,
  };
}

function inferredClientLane(selected?: Record<string, any>) {
  const channel = String(selected?.channel || "");
  if (channel.includes("A/Home") || channel.includes("Reality")) return "client_observed";
  if (Number(selected?.total_bytes || 0) > 0) return "client_observed";
  return "unknown_review";
}

function fallbackClientLaneRows(selected: Record<string, any> | undefined, route: string) {
  const total = siteBytes(selected || {});
  if (!selected || total <= 0) return [];
  return [{
    client_key: selected.client_key || selected.id || selected.device_key || selected.label || "",
    client_label: selected.client_label || selected.label || selected.device_label || "",
    channel: selected.channel || "Unknown",
    route,
    confidence: selected.confidence || "estimated",
    traffic_class: "client",
    traffic_lane: inferredClientLane(selected),
    dns_category: selected.channel?.includes("Reality") ? "user_content" : "unknown_domain",
    decision_hint: "monitor",
    enrichment_status: "inventory_fallback",
    bytes: total,
    total_bytes: total,
    via_vps_bytes: Number(selected.via_vps_bytes || 0),
    direct_bytes: Number(selected.direct_bytes || 0),
    unknown_bytes: Math.max(0, total - Number(selected.via_vps_bytes || 0) - Number(selected.direct_bytes || 0)),
    flows: Math.max(1, Number(selected.flows || selected.connections || selected.snapshot_samples || 1)),
    destinations_count: 1,
    last_seen_utc: selected.traffic_collected_at || selected.last_seen || selected.collected_at || "",
    fallback: true,
  }];
}

function fallbackClientDestinationRows(selected: Record<string, any> | undefined, route: string, lane = "all") {
  const total = siteBytes(selected || {});
  if (!selected || total <= 0) return [];
  const trafficLane = inferredClientLane(selected);
  if (lane !== "all" && lane !== trafficLane) return [];
  const reality = String(selected.channel || "").includes("Reality");
  const destination = reality ? "Home Reality ingress" : selected.label || selected.client_label || selected.id || "Client traffic";
  return [{
    client_key: selected.client_key || selected.id || selected.device_key || selected.label || "",
    client_label: selected.client_label || selected.label || selected.device_label || "",
    destination,
    destination_key: destination,
    destination_label: destination,
    category: reality ? "client.home_reality_ingress" : "client.observed",
    provider: reality ? "ghostroute" : "",
    route,
    confidence: selected.confidence || "estimated",
    traffic_class: "client",
    traffic_lane: trafficLane,
    dns_category: reality ? "user_content" : "unknown_domain",
    decision_hint: "monitor",
    enrichment_status: "inventory_fallback",
    bytes: total,
    total_bytes: total,
    via_vps_bytes: Number(selected.via_vps_bytes || 0),
    direct_bytes: Number(selected.direct_bytes || 0),
    unknown_bytes: Math.max(0, total - Number(selected.via_vps_bytes || 0) - Number(selected.direct_bytes || 0)),
    flows: Math.max(1, Number(selected.flows || selected.connections || selected.snapshot_samples || 1)),
    last_seen_utc: selected.traffic_collected_at || selected.last_seen || selected.collected_at || "",
    fallback: true,
  }];
}

function fallbackClientActivityRows(selected: Record<string, any> | undefined, route: string) {
  const total = siteBytes(selected || {});
  if (!selected || total <= 0) return [];
  return [{
    hour_key: selected.traffic_collected_at || selected.last_seen || selected.collected_at || new Date().toISOString(),
    bytes: total,
    route,
    mode: "snapshot",
  }];
}

function PopularSitesList({ title: heading, rows, dnsFallback, counterFallback, emptyTitle, emptyDetail }: { title: string; rows: Array<Record<string, any>>; dnsFallback?: Array<Record<string, any>>; counterFallback?: Array<Record<string, any>>; emptyTitle?: string; emptyDetail?: string }) {
  const residualRows = counterFallback || [];
  const visible: Array<Record<string, any>> = composePopularSiteRows(rows, dnsFallback || [], []);
  const evidenceLabel = rows.length && residualRows.length
    ? "byte-attributed + unmapped residual"
    : rows.length ? "byte-attributed traffic" : "fallback evidence";
  return (
    <section className="card client-popular-sites-list">
      <div className="toolbar">
        <h3>{heading}</h3>
        <span className="subtle">{evidenceLabel}</span>
      </div>
      {visible.length === 0 && residualRows.length === 0 ? (
        <EmptyState
          title={emptyTitle || "No site evidence for this client"}
          detail={emptyDetail || "No DNS, flow, or destination evidence was tied to this client in the selected day."}
        />
      ) : (
        <div className="detail-list">
          {visible.map((row) => (
            <div className="detail-row popular-site-row" key={`${row.id || row.label}-${row.rank}`}>
              <span>
                <strong>{row.rank}. {row.label}</strong>
                <small className="subtle block-detail">{row.laneLabel} · {row.flows || 0} {row.dnsOnly ? "DNS hits" : row.counterOnly ? "counter flows" : "flows"}</small>
              </span>
              <strong>
                {row.dnsOnly ? "not byte-attributed" : bytes(siteBytes(row))}
                <RouteBadge value={row.route || routeFromBytes(row)} />
              </strong>
            </div>
          ))}
          {residualRows.map((row) => (
            <div className="detail-row popular-site-row" key={row.id || row.label}>
              <span>
                <strong>{row.label}</strong>
                <small className="subtle block-detail">{row.laneLabel} · {row.flows || 0} counter flows</small>
              </span>
              <strong>{bytes(siteBytes(row))} <RouteBadge value={row.route || routeFromBytes(row)} /></strong>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ReviewSummaryBadges({ rows, labelFor }: { rows: Array<[string, number]>; labelFor: (value: string) => string }) {
  if (rows.length === 0) return <span className="subtle">No rows</span>;
  return (
    <div className="review-summary-badges">
      {rows.map(([value, count]) => (
        <span className="badge confidence-dns-interest" key={value}>
          {labelFor(value)} <strong>{count}</strong>
        </span>
      ))}
    </div>
  );
}

export default async function ClientsPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const mobile = await isMobileRequest();
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  const selectedClientParam = scalar(params.client) || "";
  const selectedLane = laneTabs.some((tab) => tab.value === scalar(params.lane)) ? String(scalar(params.lane)) : "all";
  const showInactive = scalar(params.showInactive) === "1";
  const listFilters = { ...filters, client: "all" };
  const page = Math.max(1, Number.parseInt(scalar(params.page) || "1", 10) || 1);
  const pageSize = boundedPageSize(scalar(params.pageSize), { desktop: 25, mobile: 10, min: 10, desktopMax: 100, mobileMax: 10 }, mobile);
  const clientsPage = listClientInventory({ page, pageSize, filters: listFilters, showInactive });
  const isRegistryBacked = (row: Record<string, any>) =>
    row.registry_registered === true ||
    row.client_attributed === true ||
    row.attribution_confidence === "operator-local" ||
    row.source === "registry";
  const isUnattributed = (row: Record<string, any>) => {
    const reviewState = String(row.review_state || "");
    if (reviewState === "registry_known") return false;
    if (["active_unattributed", "raw_ip_source", "service_source", "low_signal", "stale_historical"].includes(reviewState)) return true;
    const backed = isRegistryBacked(row);
    if (!backed && row.client_attributed === false) return true;
    if (!backed && row.attribution_state === "needs_attribution") return true;
    if (!backed && row.role === "Needs attribution") return true;
    if (!backed && row.role === "Unattributed mobile ingress source") return true;
    if (!backed && row.role === "Unknown device" && Number(row.total_bytes || 0) < 1024 * 1024) return true;
    return !backed && (isIpLiteral(row.label) || isIpLiteral(row.client_label) || isIpLiteral(row.device_label));
  };
  const inventoryRows = clientsPage.rows as Array<Record<string, any>>;
  const primaryRows = inventoryRows.filter((row) => !isUnattributed(row));
  const unattributedRows = inventoryRows.filter((row) => isUnattributed(row));
  const reviewCounts = unattributedRows.reduce((acc: Record<string, number>, row) => {
    const state = String(row.review_state || "manual_review");
    acc[state] = (acc[state] || 0) + 1;
    return acc;
  }, {});
  const actionCounts = unattributedRows.reduce((acc: Record<string, number>, row) => {
    const action = String(row.suggested_action || "manual_review");
    acc[action] = (acc[action] || 0) + 1;
    return acc;
  }, {});
  const activeRows = inventoryRows.filter((row) => Number(row.total_bytes || 0) > 0);
  const knownRows = primaryRows.filter((row: Record<string, any>) => row.client_attributed !== false && !String(row.role || row.label || "").toLowerCase().includes("unknown"));
  const selectedLookup = selectedClientParam
    ? listClientInventory({ page: 1, pageSize: 1, filters: { ...listFilters, client: selectedClientParam }, showInactive: true }).rows[0]
    : undefined;
  const selected: Record<string, any> | undefined =
    selectedLookup ||
    inventoryRows.find((row) => selectedClientParam && matchesClientFilter(row, selectedClientParam));
  const selectedClientId = selectedClientValue(selected);
  const model = buildLightweightShellModel(filters, { devices: clientsPage.rows });
  const tokens = clientTokens(selected);
  const selectedAlerts = selected ? listAlarmEvents({ page: 1, pageSize: 5, filters: { ...filters, search: selectedClientId } }).rows : [];
  const selectedRoute = selected ? routeFromBytes(selected) : "Unknown";
  const rawSelectedActivity = selected ? listClientActivity(selected, filters.period || "today") : [];
  const selectedActivity = rawSelectedActivity.length ? rawSelectedActivity : fallbackClientActivityRows(selected, selectedRoute);
  const rawSelectedLaneRows = selected ? listClientLaneSummary(selected, filters.period || "today", { limit: 80 }) : [];
  const selectedLaneRows = rawSelectedLaneRows.length ? rawSelectedLaneRows : fallbackClientLaneRows(selected, selectedRoute);
  const selectedLaneSummary = reconcileLaneSummary(summarizeLaneRows(selectedLaneRows), selected);
  const rawSelectedLaneDestinations = selected ? listClientDestinationsByLane(selected, filters.period || "today", { lane: selectedLane, limit: 16 }) : [];
  const selectedLaneDestinations = rawSelectedLaneDestinations.length ? rawSelectedLaneDestinations : fallbackClientDestinationRows(selected, selectedRoute, selectedLane);
  const rawSelectedAllDestinations = selected ? listClientDestinationsByLane(selected, filters.period || "today", { lane: "all", limit: 120 }) : [];
  const selectedAllDestinations = rawSelectedAllDestinations.length ? rawSelectedAllDestinations : fallbackClientDestinationRows(selected, selectedRoute, "all");
  const selectedDomainBreakdown = selected ? listClientDomainBreakdown(selected, filters.period || "today", { limit: 120 }) : [];
  const selectedSiteEvidence = selected ? listClientSiteEvidence(selected, filters.period || "today", { limit: 160 }) : [];
  const selectedSiteRows = selectedSiteEvidence.length ? selectedSiteEvidence : [...selectedAllDestinations, ...selectedDomainBreakdown];
  const excludedSiteLabels = selected ? [
    selected.id,
    selected.label,
    selected.client,
    selected.client_key,
    selected.device_key,
    selected.owner,
    selected.owner_profile,
    ...(tokens || []),
  ] : [];
  const selectedClientSites = groupPopularSites(selectedSiteRows, "client", 15, { excludeLabels: excludedSiteLabels });
  const selectedServiceSites = groupPopularSites(selectedSiteRows, "service", 8, { excludeLabels: excludedSiteLabels });
  const selectedServiceCounterSites = counterOnlyRows(selectedSiteRows, "service", 1);
  const attributedSiteBytes = [...selectedClientSites, ...selectedServiceSites, ...selectedServiceCounterSites].reduce((sum, row) => sum + siteBytes(row), 0);
  const hasMappedSiteRows = selectedClientSites.length > 0 || selectedServiceSites.length > 0 || selectedServiceCounterSites.length > 0;
  const selectedClientFallbackSites = hasMappedSiteRows ? [] : counterFallbackRows(selected, selectedLaneRows, selectedRoute, "client", attributedSiteBytes)
    .map((row) => ({
      ...row,
      label: "Unattributed traffic not mapped to sites",
      destination: "Unattributed traffic not mapped to sites",
      destinationLabel: "Unattributed traffic not mapped to sites",
      laneLabel: "counter-only · not mapped to a site",
    }));
  const selectedRouteEvidence = selected ? listRouteEvidenceDefects(filters.period || "today", { client: selected, limit: 12 }) : [];
  const selectedEvidenceSummary = evidenceSummary(selectedRouteEvidence, Number(selected?.total_bytes || 0));
  const filterParams = {
    desktop: mobile ? "1" : undefined,
    period: filters.period,
    route: filters.route !== "all" ? filters.route : undefined,
    channel: filters.channel !== "all" ? filters.channel : undefined,
    confidence: filters.confidence !== "all" ? filters.confidence : undefined,
    trafficClass: filters.trafficClass !== "all" ? filters.trafficClass : undefined,
    search: filters.search,
    showInactive: showInactive ? "1" : undefined,
  };
  const laneHref = (lane: string) => {
    const next = new URLSearchParams();
    Object.entries(filterParams).forEach(([key, value]) => {
      if (value) next.set(key, String(value));
    });
    next.set("page", String(clientsPage.page));
    next.set("pageSize", String(clientsPage.pageSize));
    if (selected) next.set("client", String(selectedClientId));
    if (lane !== "all") next.set("lane", lane);
    return `/clients?${next.toString()}`;
  };
  const appsHref = () => {
    const next = new URLSearchParams();
    if (filters.period && filters.period !== "today") next.set("period", filters.period);
    if (filters.route && filters.route !== "all") next.set("route", filters.route);
    if (filters.trafficClass && filters.trafficClass !== "all") next.set("trafficClass", filters.trafficClass);
    if (selected) next.set("client", String(selectedClientId));
    return `/apps?${next.toString()}`;
  };
  const clientHref = (row: Record<string, any>) => {
    const next = new URLSearchParams();
    Object.entries(filterParams).forEach(([key, value]) => {
      if (value) next.set(key, String(value));
    });
    next.set("page", String(clientsPage.page));
    next.set("pageSize", String(clientsPage.pageSize));
    next.set("client", String(selectedClientValue(row)));
    if (selectedLane !== "all") next.set("lane", selectedLane);
    return `/clients?${next.toString()}`;
  };
  const isSelectedRow = (row: Record<string, any>) => selectedClientId ? selectedClientValue(row) === selectedClientId || matchesClientFilter(row, selectedClientId) : false;
  return (
    <ConsoleShell active="/clients" model={model} filters={filters} keep={{ showInactive: showInactive ? "1" : undefined }}>
      <div className="grid cards clients-kpis explorer-metrics">
        <MetricCard label="Traffic-active" value={String(activeRows.length)} detail="clients with traffic in selected window" />
        <MetricCard label="Known/trusted" value={String(knownRows.length)} detail="operator-attributed or inferred" />
        <MetricCard label="Needs attribution" value={String(unattributedRows.length)} detail="raw, stale, service or low-signal sources" />
        <MetricCard label="Inactive hidden" value={String((clientsPage as any).hiddenInactive || 0)} detail={showInactive ? "shown from client repo" : "registered clients without window traffic"} />
      </div>
      <div className="grid two clients-layout">
        <section className="card clients-card inventory-card">
          <div className="toolbar">
            <h2>Device Inventory</h2>
            <div className="clients-toolbar-meta">
              <span className="subtle">{clientsPage.total} devices · traffic for selected window</span>
              <form className="inline-check-form" action="/clients">
                {Object.entries(filterParams).filter(([key, value]) => key !== "showInactive" && value).map(([key, value]) => (
                  <input key={key} type="hidden" name={key} value={String(value)} />
                ))}
                <input type="hidden" name="pageSize" value={String(clientsPage.pageSize)} />
                <label>
                  <input type="checkbox" name="showInactive" value="1" defaultChecked={showInactive} />
                  Show inactive registered clients
                </label>
                <button type="submit">Apply</button>
              </form>
            </div>
          </div>
          {clientsPage.rows.length === 0 ? (
            <EmptyState title="No factual inventory" />
          ) : (
            <>
              <div className="clients-table-scroll explorer-scroll" role="region" aria-label="Device inventory" tabIndex={0}>
                <table className="table clients-table">
                  <thead>
                    <tr>
                      <th className="col-client">Device</th>
                      <th>Channel</th>
                      <th className="col-traffic">Window traffic</th>
                      <th>Owner/Profile</th>
                      <th>Type</th>
                      <th>Last seen</th>
                      <th>Status</th>
                      <th className="col-route">Route</th>
                    </tr>
                  </thead>
                  <tbody>
                    {primaryRows.map((row) => (
                      <tr key={row.id || row.label} className={`clickable-row ${isSelectedRow(row) ? "selected" : ""}`}>
                        <td><a className="row-link" href={clientHref(row)} aria-current={isSelectedRow(row) ? "true" : undefined} title={inventoryDeviceLabel(row)}>{inventoryDeviceLabel(row)}</a></td>
                        <td><a className="row-link row-link-with-badges" href={clientHref(row)}><ChannelBadge value={row.channel} /></a></td>
                        <td><a className="row-link" href={clientHref(row)}>{bytes(row.total_bytes || 0)}</a></td>
                        <td><a className="row-link" href={clientHref(row)}>{row.owner || row.client_label || "Inventory"}</a></td>
                        <td><a className="row-link" href={clientHref(row)}>{row.device_type || row.role || "Unknown device"}</a></td>
                        <td><a className="row-link" href={clientHref(row)}>{timeWithMillis(row.display_ts_utc || row.last_seen || row.event_ts_utc || row.collected_at, true)}</a></td>
                        <td><a className="row-link row-link-with-badges" href={clientHref(row)}><StatusBadge value={row.status || "Inactive"} /></a></td>
                        <td><a className="row-link row-link-with-badges" href={clientHref(row)}><RouteBadge value={routeFromBytes(row)} /></a></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {unattributedRows.length > 0 ? (
                <>
                  <h3 style={{ marginTop: 16 }}>Needs attribution / low-signal sources</h3>
                  <div className="status-grid" style={{ marginBottom: 14 }}>
                    <div className="status-card">
                      <span className="subtle">Review states</span>
                      <ReviewSummaryBadges rows={Object.entries(reviewCounts)} labelFor={title} />
                      <p className="subtle">No automatic deletion. Stale rows can be hidden after review; active raw/mobile rows need registry aliases or a keep-diagnostic decision.</p>
                    </div>
                    <div className="status-card">
                      <span className="subtle">Suggested actions</span>
                      <ReviewSummaryBadges rows={Object.entries(actionCounts)} labelFor={reviewActionLabel} />
                      <p className="subtle">Raw IP usually means a missing IP/MAC alias. Service sources are diagnostics. Low-signal rows should wait for more traffic evidence.</p>
                    </div>
                  </div>
                  <div className="clients-table-scroll explorer-scroll" role="region" aria-label="Sources needing attribution" tabIndex={0}>
                    <table className="table clients-table">
                      <thead>
                        <tr>
                          <th className="col-client">Device</th>
                          <th>Channel</th>
                          <th className="col-traffic">Window traffic</th>
                          <th>Review state</th>
                          <th>Suggested action</th>
                          <th>Reason</th>
                          <th>Last seen</th>
                          <th>Status</th>
                          <th className="col-route">Route</th>
                        </tr>
                      </thead>
                      <tbody>
                        {unattributedRows.map((row) => (
                          <tr key={row.id || row.label} className={`clickable-row ${isSelectedRow(row) ? "selected" : ""}`}>
                            <td><a className="row-link" href={clientHref(row)} aria-current={isSelectedRow(row) ? "true" : undefined} title={row.label}>{row.label || "Unknown LAN device"}</a></td>
                            <td><a className="row-link row-link-with-badges" href={clientHref(row)}><ChannelBadge value={row.channel} /></a></td>
                            <td><a className="row-link" href={clientHref(row)}>{bytes(row.total_bytes || 0)}</a></td>
                            <td>
                              <a className="row-link" href={clientHref(row)}>
                                {row.review_state ? title(row.review_state) : row.role || "Unknown device"}
                              </a>
                            </td>
                            <td><a className="row-link" href={clientHref(row)}>{reviewActionLabel(row.suggested_action)}</a></td>
                            <td><a className="row-link" href={clientHref(row)}><small className="subtle block-detail">{row.review_reason || row.role || "manual review"}</small></a></td>
                            <td><a className="row-link" href={clientHref(row)}>{timeWithMillis(row.display_ts_utc || row.last_seen || row.event_ts_utc || row.collected_at, true)}</a></td>
                            <td><a className="row-link row-link-with-badges" href={clientHref(row)}><StatusBadge value={row.status || "Inactive"} /></a></td>
                            <td><a className="row-link row-link-with-badges" href={clientHref(row)}><RouteBadge value={routeFromBytes(row)} /></a></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : null}
              <Pagination
                basePath="/clients"
                page={clientsPage.page}
                pageSize={clientsPage.pageSize}
                total={clientsPage.total}
                totalPages={clientsPage.totalPages}
                extraParams={filterParams}
              />
            </>
          )}
        </section>
        {mobile ? null : <aside className="card side-panel">
          <div className="panel-title">
            <h2>{selected?.label || "Client details"}</h2>
            {selected ? <ConfidenceBadge value={selected.confidence} /> : null}
          </div>
          {!selected ? (
            <div className="device-placeholder">
              <MonitorSmartphone size={32} strokeWidth={1.5} />
              <strong>Select a device to inspect details</strong>
              <span>View routes, traffic lanes and activity for the selected window.</span>
            </div>
          ) : (
            <>
              <div className="detail-list">
                <div className="detail-row"><span>Window traffic</span><strong>{bytes(selected.total_bytes || 0)}</strong></div>
                <div className="detail-row"><span>Owner/Profile</span><strong>{selected.owner || selected.client_label || "Inventory"}</strong></div>
                <div className="detail-row"><span>Device type</span><strong>{selected.device_type || selected.role || "Unknown device"}</strong></div>
                {selected.aliases?.length > 1 ? (
                  <div className="detail-row"><span>Observed labels</span><strong>{selected.aliases.slice(0, 4).join(", ")}</strong></div>
                ) : null}
                {selected.observed_identities?.length ? (
                  <div className="detail-row">
                    <span>Observed identities</span>
                    <strong>{selected.observed_identities.slice(0, 8).join(", ")}</strong>
                  </div>
                ) : null}
                <div className="detail-row"><span>Access channel</span><strong><ChannelBadge value={selected.channel} /></strong></div>
                <div className="detail-row"><span>Status</span><strong><StatusBadge value={selected.status || "Inactive"} /></strong></div>
                <div className="detail-row"><span>Last seen</span><strong>{timeWithMillis(selected.display_ts_utc || selected.last_seen || selected.event_ts_utc || selected.collected_at, true)}</strong></div>
                <div className="detail-row"><span>Traffic observed</span><strong>{selected.traffic_collected_at ? timeWithMillis(selected.traffic_collected_at, true) : "not in window"}</strong></div>
                <div className="detail-row"><span>Route behavior</span><strong><RouteBadge value={selectedRoute} /></strong></div>
                <div className="detail-row"><span>Volume confidence</span><strong>{selected.confidence || "unknown"}</strong></div>
                <div className="detail-row"><span>Review state</span><strong>{selected.review_state ? title(selected.review_state) : "registry known"}</strong></div>
                {selected.review_reason ? (
                  <div className="detail-row"><span>Review reason</span><strong>{selected.review_reason}</strong></div>
                ) : null}
              </div>
              <SplitBars
                vps={selected.via_vps_bytes || 0}
                direct={selected.direct_bytes || 0}
                unknown={Math.max(0, Number(selected.total_bytes || 0) - Number(selected.via_vps_bytes || 0) - Number(selected.direct_bytes || 0))}
              />
              {Number(selected.unknown_bytes || 0) > 0 ? <p className="subtle">Unknown means the route of these bytes was not measured. Client identity and measured volume are independent of route and destination evidence.</p> : null}
              <div className="toolbar compact-toolbar" style={{ marginTop: 16 }}>
                <h3>App/DNS detail</h3>
                <a className="muted-button" href={appsHref()}>Open Apps <ArrowUpRight size={14} /></a>
              </div>
              <h3>Traffic lanes</h3>
              <div className="detail-list">
                {laneTabs.map((tab) => (
                  <div className="detail-row" key={tab.value}>
                    <span>
                      <a href={laneHref(tab.value)}>{tab.label}</a>
                      <small className="subtle block-detail">
                        {(selectedLaneSummary[tab.value]?.flows || 0)} observations · {(selectedLaneSummary[tab.value]?.destinations || 0)} destinations{selectedLaneSummary[tab.value]?.reconciled ? " · window total reconciled" : ""}
                      </small>
                    </span>
                    <strong>{bytes(selectedLaneSummary[tab.value]?.bytes || 0)}</strong>
                  </div>
                ))}
              </div>
              <nav className="intelligence-tabs" aria-label="Client traffic lane filters">
                {laneTabs.map((tab) => (
                  <a className={`muted-button ${selectedLane === tab.value ? "active" : ""}`} href={laneHref(tab.value)} key={tab.value}>
                    {tab.label}
                  </a>
                ))}
              </nav>
              <h3>Route evidence</h3>
              <div className="detail-list">
                <div className="detail-row"><span>Proven</span><strong>{bytes(selectedEvidenceSummary.proven)}</strong></div>
                <div className="detail-row"><span>Counter allocated</span><strong>{bytes(selectedEvidenceSummary.counter)}</strong></div>
                <div className="detail-row"><span>Policy intent</span><strong>{bytes(selectedEvidenceSummary.intent)}</strong></div>
                <div className="detail-row"><span>Mismatch</span><strong>{bytes(selectedEvidenceSummary.mismatch)}</strong></div>
                <div className="detail-row"><span>Unknown</span><strong>{bytes(selectedEvidenceSummary.unknown)}</strong></div>
              </div>
              {selectedRouteEvidence.length ? (
                <div className="detail-list">
                  {selectedRouteEvidence.slice(0, 6).map((row: Record<string, any>) => (
                    <div className="detail-row" key={`${row.destination_key}-${row.route_evidence}-${row.route_verification}`}>
                      <span>
                        {trafficDisplayDestination(row)}
                        <small className="subtle block-detail">{title(row.route_evidence)} · {title(row.route_verification)} · {title(row.traffic_lane)}</small>
                      </span>
                      <strong>{bytes(row.bytes || row.total_bytes || 0)} <RouteBadge value={row.route} /></strong>
                    </div>
                  ))}
                </div>
              ) : <div className="subtle">No route evidence defects for the selected window.</div>}
              <h3>Client activity</h3>
              <ClientActivityChart rows={selectedActivity} />
              <h3>Destinations by lane</h3>
              {selectedLaneDestinations.length === 0 ? (
                <EmptyState title="No destinations for selected lane" />
              ) : (
                <div className="detail-list">
                  {selectedLaneDestinations.map((row: Record<string, any>) => (
                    <div className="detail-row" key={`${row.destination_key}-${row.traffic_lane}-${row.route}-${row.decision_hint}`}>
                      <span>
                        {trafficDisplayDestination(row)}
                        <small className="subtle block-detail">
                          {title(row.traffic_lane)} · {title(row.dns_category)} · {row.provider || row.category || title(row.decision_hint)}
                        </small>
                      </span>
                      <strong>{bytes(row.bytes || 0)} <RouteBadge value={row.route || routeFromBytes(row)} /></strong>
                    </div>
                  ))}
                </div>
              )}
              <h3 style={{ marginTop: 16 }}>Alerts</h3>
              {selectedAlerts.length === 0 ? (
                <div className="subtle">No client-specific alerts in latest snapshots.</div>
              ) : (
                <div className="detail-list">
                  {selectedAlerts.map((row: Record<string, any>, idx: number) => (
                    <div className="detail-row" key={idx}>
                      <span>
                        {row.title}
                        {row.detail ? <small className="subtle block-detail">{row.detail}</small> : null}
                      </span>
                      <strong>{row.severity}</strong>
                    </div>
                  ))}
                </div>
              )}
              <ConfidenceHelp />
              <RawEvidence value={{
                client: compactClientEvidence(selected),
                laneSummary: selectedLaneRows.slice(0, 8).map(compactTrafficEvidence),
                laneDestinations: selectedLaneDestinations.slice(0, 8).map(compactTrafficEvidence),
                routeEvidence: selectedRouteEvidence.slice(0, 8).map(compactTrafficEvidence),
                activity: selectedActivity.slice(-8).map((row) => ({
                  hour_key: row.hour_key,
                  bytes: row.bytes,
                  route: row.route,
                  mode: row.mode,
                })),
                alerts: selectedAlerts.slice(0, 5).map(compactAlertEvidence),
              }} />
            </>
          )}
        </aside>}
      </div>
      {!mobile && selected ? (
        <section className="client-popular-sites-section" style={{ marginTop: 14 }}>
          <div className="toolbar">
            <h2>Most popular sites for {selected.label || selected.client_label || selected.id}</h2>
            <span className="subtle">{filters.period || "today"} · byte-attributed traffic for selected client</span>
          </div>
          <div className="grid two">
            <PopularSitesList title="Client sites" rows={selectedClientSites} counterFallback={selectedClientFallbackSites} />
            <PopularSitesList
              title="Service/system sites"
              rows={selectedServiceSites}
              counterFallback={selectedServiceCounterSites}
              emptyTitle="No service/system site evidence"
              emptyDetail="No service-background DNS, flow, or destination evidence was tied to this client in the selected day."
            />
          </div>
        </section>
      ) : null}
    </ConsoleShell>
  );
}
