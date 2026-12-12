import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { channelColors } from "@/lib/channel-colors";
import { observedClientLabel } from "@/lib/device-attribution.mjs";
import { ConsoleShell } from "@/components/ConsoleShell";
import { bytes, ConfidenceBadge, EmptyState, MetricCard, RouteBadge, StatusBadge } from "@/components/Widgets";
import { buildDashboardModel, channelTrafficForPeriod, recentChannelTraffic } from "@/lib/server/selectors/dashboard";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { groupAttributionRows, isPrimaryTrafficDestinationLabel, trafficDisplayDestination } from "@/lib/traffic-window.mjs";
import { trafficIntelligenceFor } from "@/lib/traffic-classification.mjs";
import { attributionEligibility, isAttributableSiteRow } from "@/lib/attribution-eligibility.mjs";
import { rankAppFamilyEvidence } from "@/lib/dashboard-analytics.mjs";
import { routeSplitLabel } from "@/lib/route-split-label.mjs";
import { trafficRankingMetrics } from "@/lib/traffic-ranking.mjs";

function share(value: number, total: number) {
  return total > 0 ? Math.round((value / total) * 100) : 0;
}

function formatShare(value: number, total: number) {
  if (!total) return "—";
  const percent = 100 * value / total;
  return percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
}

function observedBytes(row: Record<string, any>) {
  const explicit = [row.bytes, row.total_bytes, row.totalBytes, row.observed_bytes]
    .map((value) => Number(value || 0))
    .find((value) => Number.isFinite(value) && value > 0);
  if (explicit) return explicit;
  return Number(row.via_vps_bytes || row.viaVpsBytes || 0)
    + Number(row.direct_bytes || row.directBytes || 0)
    + Number(row.unknown_bytes || row.unknownBytes || 0);
}

function unknownBytes(row: Record<string, any>) {
  return Math.max(0, observedBytes(row) - Number(row.via_vps_bytes || row.viaVpsBytes || 0) - Number(row.direct_bytes || row.directBytes || 0));
}

function trafficClassOf(row: Record<string, any>) {
  return String(row.trafficClass || row.traffic_class || "").trim();
}

function routeSplit(row: Record<string, any>) {
  const viaVps = Number(row.via_vps_bytes || row.viaVpsBytes || (row.route === "VPS" ? observedBytes(row) : 0) || 0);
  const direct = Number(row.direct_bytes || row.directBytes || (row.route === "Direct" ? observedBytes(row) : 0) || 0);
  const unknown = Math.max(0, observedBytes(row) - viaVps - direct);
  return { viaVps, direct, unknown };
}

function routeFromRoutes(routes: Set<string>) {
  const clean = Array.from(routes).filter(Boolean);
  if (clean.length === 0) return "Unknown";
  if (clean.length === 1) return clean[0];
  return "Mixed";
}

function destinationLabel(row: Record<string, any>) {
  return trafficDisplayDestination(row);
}

const dashboardNonDestinations = new Set(["client", "no site evidence", "encrypted ingress traffic", "n/a", "unknown", "unknown ip", "unknown ip only", "ip only", "ip-only destination", "unknown destination", "traffic without site attribution", "other / uncategorized"]);

function isDomainLike(value: unknown) {
  const text = String(value || "").trim();
  return Boolean(text)
    && text.includes(".")
    && !/^(\d{1,3}\.){3}\d{1,3}$/.test(text)
    && !text.includes(" ");
}

function domainForRow(row: Record<string, any>) {
  for (const candidate of [row.dns_qname, row.sni, row.domain, row.destination, row.raw?.dns_qname, row.raw?.sni, row.raw?.domain]) {
    if (isDomainLike(candidate)) return String(candidate).trim();
  }
  return "";
}

function hasDashboardDestination(row: Record<string, any>) {
  if (row.accounting_bucket || row.raw?.accounting_bucket) return false;
  if (!isAttributableSiteRow(row, { includeService: true })) return false;
  const label = destinationLabel(row).trim();
  if (dashboardNonDestinations.has(label.toLowerCase())) return false;
  return isPrimaryTrafficDestinationLabel(label);
}

function laneForRow(row: Record<string, any>) {
  return String(trafficIntelligenceFor(row).traffic_lane || row.traffic_lane || "unknown_review");
}

function destinationSection(row: Record<string, any>) {
  const trafficClass = trafficClassOf(row);
  const lane = laneForRow(row);
  if (lane === "service_system" || trafficClass === "service_background") return "service";
  return "client";
}

function isServiceEvidenceRow(row: Record<string, any>) {
  const eligibility = attributionEligibility(row);
  if (eligibility.serviceOnly) return true;
  return destinationSection(row) === "service"
    || row.traffic_role === "service_system"
    || row.app_category === "service_system"
    || row.app_family === "Service / system";
}

function destinationDetailLabel(row: Record<string, any>) {
  const domain = row.domains?.size ? String(Array.from(row.domains)[0]).trim() : "";
  return domain || String(row.destinationLabel || row.label || "").trim();
}

function isNeedsAttributionRow(row: Record<string, any>) {
  if (observedBytes(row) <= 0 || row.accounting_bucket || row.raw?.accounting_bucket) return false;
  const label = destinationLabel(row);
  const trafficClass = trafficClassOf(row);
  const lane = laneForRow(row);
  if (!isPrimaryTrafficDestinationLabel(label)) return true;
  return trafficClass === "unclassified" || lane === "unknown_review";
}

function groupDashboardDestinations(rows: Array<Record<string, any>>, limit = 10) {
  const grouped = new Map<string, Record<string, any>>();
  for (const row of rows) {
    if (observedBytes(row) <= 0 || !hasDashboardDestination(row)) continue;
    const label = destinationLabel(row);
    const section = destinationSection(row);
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
      clients: new Set<string>(),
      routes: new Set<string>(),
      lanes: new Set<string>(),
      domains: new Set<string>(),
    };
    const rowBytes = observedBytes(row);
    const split = routeSplit(row);
    current.bytes += rowBytes;
    current.total_bytes += rowBytes;
    current.via_vps_bytes += split.viaVps;
    current.direct_bytes += split.direct;
    current.unknown_bytes += split.unknown;
    current.viaVpsBytes += split.viaVps;
    current.directBytes += split.direct;
    current.unknownBytes += split.unknown;
    current.connections += Number(row.connections || 0);
    if (row.client) current.clients.add(String(row.client));
    if (row.route) current.routes.add(String(row.route));
    current.lanes.add(laneForRow(row));
    const domain = domainForRow(row);
    if (domain) current.domains.add(domain);
    grouped.set(key, current);
  }
  const sectionRank = (row: Record<string, any>) => row.section === "service" ? 1 : 0;
  return Array.from(grouped.values())
    .sort((a, b) => sectionRank(a) - sectionRank(b) || Number(b.bytes || 0) - Number(a.bytes || 0))
    .slice(0, limit)
    .map((row, idx) => ({
      ...row,
      rank: idx + 1,
      route: routeFromRoutes(row.routes || new Set()),
      detail: [
        destinationDetailLabel(row),
        row.clients?.size ? `${row.clients.size} client${row.clients.size === 1 ? "" : "s"}` : "",
        row.connections ? `${row.connections} sessions` : "",
      ].filter(Boolean).join(" · "),
    }));
}

function pct(value: number, total: number) {
  return total > 0 ? Math.min(100, Math.round((value / total) * 100)) : 0;
}

function compactBytes(value: number) {
  if (!value) return "0 B";
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(value >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(value >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
  return bytes(value);
}

function trafficIntelSummary(rows: Array<Record<string, any>>) {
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
    const rowBytes = observedBytes(row);
    if (rowBytes <= 0) continue;
    const intel = trafficIntelligenceFor(row);
    const lane = String(intel.traffic_lane || "unknown_review") as keyof typeof summary;
    if (lane in summary) summary[lane] += rowBytes;
    if (intel.decision_hint === "block_candidate") summary.block_candidate += 1;
    if (intel.decision_hint === "ask_user") summary.ask_user += 1;
  }
  return summary;
}

function rankPreparedClients(rows: Array<Record<string, any>>, limit = 5) {
  const visible = rows.filter((row) => observedBytes(row) > 0).slice(0, limit);
  const total = visible.reduce((sum, row) => sum + observedBytes(row), 0) || 1;
  return visible.map((row, idx) => ({
    ...row,
    rank: idx + 1,
    key: row.key || row.client_key || row.id || row.label,
    label: observedClientLabel(row),
    bytes: observedBytes(row),
    total_bytes: observedBytes(row),
    viaVpsBytes: Number(row.via_vps_bytes || row.viaVpsBytes || 0),
    directBytes: Number(row.direct_bytes || row.directBytes || 0),
    unknownBytes: unknownBytes(row),
    sharePct: row.sharePct || share(observedBytes(row), total),
    status: row.status || (observedBytes(row) > 0 ? "OK" : "Inactive"),
  }));
}

function topPreparedRows(rows: Array<Record<string, any>> | undefined, limit = 10): Array<Record<string, any>> {
  return (rows || [])
    .filter((row) => observedBytes(row) > 0)
    .slice(0, limit)
    .map((row, idx) => ({ ...row, rank: row.rank || idx + 1 }));
}

function groupAppFamiliesFromRows(rows: Array<Record<string, any>>, limit = 5) {
  return rankAppFamilyEvidence(rows, limit);
}

function maxSeries(points: Array<Record<string, any>>, keys: string[]) {
  return Math.max(1, ...points.flatMap((point) => keys.map((key) => Number(point[key] || 0))));
}

function chartPosition(point: Record<string, any>, index: number, count: number) {
  return String(point.measurement || "").startsWith("cumulative_")
    ? Number.parseInt(point.hour, 10) / 23
    : count === 1 ? 0 : index / (count - 1);
}

function linePath(points: Array<Record<string, any>>, key: string, max: number, width = 100, height = 54) {
  if (points.length === 0) return "";
  return points.map((point, idx) => {
    const x = chartPosition(point, idx, points.length) * width;
    const y = height * (1 - Number(point[key] || 0) / max);
    return `${idx === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`;
  }).join(" ");
}

function areaPath(points: Array<Record<string, any>>, key: string, max: number, width = 100, height = 54) {
  const path = linePath(points, key, max, width, height);
  if (!path) return "";
  const x = (point: Record<string, any>, index: number) => chartPosition(point, index, points.length) * width;
  return `${path} L ${x(points[points.length - 1], points.length - 1).toFixed(2)} ${height} L ${x(points[0], 0).toFixed(2)} ${height} Z`;
}

const series = [
  { id: "total", key: "totalBytes", label: "Total" },
  { id: "vps", key: "viaVpsBytes", label: "Via VPS" },
  { id: "direct", key: "directBytes", label: "Direct" },
  { id: "unknown", key: "unknownBytes", label: "Unknown" },
] as const;

function TrafficTodayChart({ points }: { points: Array<Record<string, any>> }) {
  const peak = maxSeries(points, series.map(({ key }) => key));
  const unit = 1024 ** Math.min(4, Math.floor(Math.log(peak) / Math.log(1024)));
  const step = Math.max(1, unit * 10 ** Math.floor(Math.log10(peak / unit / 4)));
  const max = Math.ceil(peak / (4 * step)) * 4 * step;
  const cumulative = points.some(point => String(point.measurement || "").startsWith("cumulative_"));
  return (
    <section className="card dashboard-traffic-card">
      <div className="dashboard-card-head">
        <h2>Traffic today</h2>
        <span className="dashboard-caption">{cumulative ? "Cumulative observations" : "Observed intervals"}</span>
      </div>
      <div className="chart-legend">
        {series.map(item => <span className={`legend-${item.id}`} key={item.id}>{item.label}</span>)}
      </div>
      {points.length === 0 ? <EmptyState title="No traffic observations today" /> : (
        <div className="traffic-plot">
          {[4, 3, 2, 1, 0].map(tick => (
            <div className="traffic-guide" key={tick} style={{ bottom: `${tick * 25}%` }}>
              <span>{tick ? compactBytes(Math.round(max * tick / 4)).replace(".0 ", " ") : "0"}</span>
            </div>
          ))}
          {[0, 4, 8, 12, 16, 20, 23].map(hour => (
            <span className="traffic-tick" key={hour} style={{ left: `${hour / 23 * 100}%` }}>{String(hour).padStart(2, "0")}:00</span>
          ))}
          <svg className="traffic-traces" viewBox="0 0 100 54" role="img" aria-label="Traffic today chart" preserveAspectRatio="none">
            <defs>
              <linearGradient id="total-wash" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="currentColor" stopOpacity=".16" />
                <stop offset="1" stopColor="currentColor" stopOpacity=".01" />
              </linearGradient>
              <linearGradient id="vps-wash" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="var(--mint)" stopOpacity=".22" />
                <stop offset="1" stopColor="var(--mint)" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path className="area-total" d={areaPath(points, "totalBytes", max)} />
            <path className="area-vps" d={areaPath(points, "viaVpsBytes", max)} />
            {series.map(item => <path className={`line-${item.id}`} key={item.id} d={linePath(points, item.key, max)} />)}
          </svg>
          {points.map((point, index) => {
            const x = chartPosition(point, index, points.length);
            return (
              <div className="traffic-sample" tabIndex={0} role="group" key={point.hour} style={{ left: `${x * 100}%` }}
                aria-label={`${point.hour} · ${series.map(item => `${item.label} ${bytes(point[item.key])}`).join(", ")}`}>
                {series.map(item => <i key={item.id} className={`legend-${item.id}`} style={{ bottom: `${Number(point[item.key] || 0) / max * 100}%` }} />)}
                <div className={`traffic-readout${x > 0.5 ? " readout-left" : ""}`} aria-hidden="true">
                  <strong>{point.hour} MSK</strong>
                  {series.map(item => (
                    <div className={`legend-${item.id}`} key={item.id}><span>{item.label}</span>{bytes(point[item.key])}</div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function RouteSplit({ observed, viaVps, direct, windowLabel }: {
  observed: number;
  viaVps: number;
  direct: number;
  windowLabel: string;
}) {
  const unknown = Math.max(0, observed - viaVps - direct);
  const routes = [
    { ...series[1], value: viaVps },
    { ...series[2], value: direct },
    { ...series[3], value: unknown },
  ];
  // Keep the ribbons proportional to measured volume at both ends.
  const scale = observed > 0 ? 56 / observed : 0;
  return (
    <section className="card dashboard-split">
      <div className="dashboard-card-head">
        <h2>Route split</h2>
        <span className="dashboard-caption">{windowLabel}</span>
      </div>
      <div className="split-total"><strong>{bytes(observed)}</strong><span>Observed traffic</span></div>
      <div className="split-layout">
        <div className="split-graphic">
          {observed > 0 ? (
            <svg viewBox="0 0 160 204" preserveAspectRatio="none" aria-hidden="true">
              {routes.map(({ value, id }, index) => {
                if (!value) return null;
                const size = value * scale;
                const y = 74 + [0, viaVps, viaVps + direct][index] * scale;
                const end = 34 + index * 68 - size / 2;
                return (
                  <g key={id} className={`legend-${id}`}>
                    <linearGradient id={`ribbon-${id}`}>
                      <stop offset="0" stopColor="currentColor" stopOpacity=".24" />
                      <stop offset=".76" stopColor="currentColor" stopOpacity=".82" />
                      <stop offset="1" stopColor="currentColor" stopOpacity=".55" />
                    </linearGradient>
                    <path fill={`url(#ribbon-${id})`} d={`M 4 ${y} H 26 C 85 ${y} 78 ${end} 139 ${end} H 156 v ${size} H 139 C 78 ${end + size} 85 ${y + size} 26 ${y + size} H 4 Z`} />
                    <rect fill="currentColor" x="156" y={end} width="4" height={size} rx="1" />
                  </g>
                );
              })}
              <rect fill="var(--text)" fillOpacity=".85" x="0" y="74" width="4" height="56" rx="1" />
            </svg>
          ) : <span>No observed volume</span>}
        </div>
        <dl>
          {routes.map(({ value, id, label }) => (
            <div key={id} className={`legend-${id}`}>
              <dt>{label}</dt>
              <dd>{bytes(value)}<span>{formatShare(value, observed)}</span></dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

function RankedClients({ rows }: { rows: Array<Record<string, any>> }) {
  const max = Math.max(1, ...rows.map((row) => observedBytes(row)));
  return (
    <section className="card dashboard-rank-card">
      <div className="dashboard-card-head">
        <h2>Top clients</h2>
        <Link className="dashboard-card-link" href="/clients">Open all <ArrowUpRight size={14} aria-hidden="true" /></Link>
      </div>
      {rows.length === 0 ? <EmptyState title="No client traffic observed" /> : (
        <div className="dashboard-rank-list">
          {rows.map((row) => (
            <div className="dashboard-rank-row" key={row.key || row.label}>
              <span className="rank-index">{row.rank}</span>
              <div className="rank-title"><strong title={row.label}>{row.label}</strong><small title={row.channel}>{row.channel || "not observed"}</small></div>
              <div className="rank-meter">
                <strong>{compactBytes(observedBytes(row))}</strong><span>{row.sharePct || 0}%</span>
                <small title="Traffic without route evidence cannot be attributed to VPS or direct">{routeSplitLabel(row.viaVpsBytes || row.via_vps_bytes, row.directBytes || row.direct_bytes, row.unknownBytes || unknownBytes(row), compactBytes)}</small>
                <i><b style={{ width: `${pct(observedBytes(row), max)}%` }} /></i>
              </div>
              <span className="rank-status" title="Traffic observed; see Channels for runtime health">Observed</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function RankedDestinations({ rows }: { rows: Array<Record<string, any>> }) {
  const metrics = trafficRankingMetrics(rows, observedBytes);
  return (
    <section className="card dashboard-rank-card dashboard-destinations">
      <div className="dashboard-card-head">
        <h2>Top destinations</h2>
        <Link className="dashboard-card-link" href="/traffic">Open all <ArrowUpRight size={14} aria-hidden="true" /></Link>
      </div>
      <p className="subtle">Shares of displayed destination evidence only.</p>
      {rows.length === 0 ? <EmptyState title="No attributed destinations in collected detail" /> : (
        <div className="dashboard-rank-list">
          {rows.map((row, index) => (
            <div className="dashboard-rank-row destination-row" key={row.key || row.label}>
              <span className="rank-index">{row.rank}</span>
              <div className="rank-title"><strong title={row.label}>{row.label}</strong><small title={row.detail}>{row.detail || "not observed"}</small></div>
              <RouteBadge value={row.route} />
              <div className="rank-meter">
                <strong>{compactBytes(observedBytes(row))}</strong><span>{metrics[index].sharePct}%</span>
                <small>VPS {compactBytes(row.viaVpsBytes || 0)} · Direct {compactBytes(row.directBytes || 0)} · Unknown {compactBytes(row.unknownBytes || 0)}</small>
                <i><b style={{ width: `${metrics[index].relativePct}%` }} /></i>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function RankedApps({ rows }: { rows: Array<Record<string, any>> }) {
  const metrics = trafficRankingMetrics(rows, observedBytes);
  return (
    <section className="card dashboard-rank-card">
      <div className="dashboard-card-head">
        <h2>Top app families</h2>
        <Link className="dashboard-card-link" href="/apps">Open Apps</Link>
      </div>
      <p className="subtle">Shares of displayed app evidence. Some encrypted traffic may be missing.</p>
      {rows.length === 0 ? <EmptyState title="No attributed applications in collected detail" /> : (
        <div className="dashboard-rank-list">
          {rows.map((row, index) => (
            <div className="dashboard-rank-row destination-row" key={row.app_family}>
              <span className="rank-index">{row.rank}</span>
              <div className="rank-title">
                <strong title={row.app_family}>{row.app_family}</strong>
                <small>{(row.sample_domains || []).slice(0, 3).join(", ") || row.app_category || "not observed"}</small>
              </div>
              <RouteBadge value={row.route} />
              <div className="rank-meter">
                <strong>{compactBytes(observedBytes(row))}</strong><span>{metrics[index].sharePct}%</span>
                <small>{row.dns_queries || 0} linked DNS queries · App match: {row.app_confidence || "estimated"}</small>
                <i><b style={{ width: `${metrics[index].relativePct}%` }} /></i>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function UsageChart({ points, note }: { points: Array<Record<string, any>>; note?: string }) {
  const max = maxSeries(points, ["vpsBytes", "lteBytes", "vpsForecastBytes"]);
  const labels = points.filter((_, idx) => idx === 0 || idx === Math.floor(points.length / 2) || idx === points.length - 1);
  return (
    <section className="card dashboard-chart-card dashboard-usage-card">
      <div className="dashboard-card-head">
        <h2>Traffic usage</h2>
        <div className="dashboard-card-actions"><span>By day</span></div>
      </div>
      <div className="chart-legend">
        <span className="legend-vps">VPS cumulative</span>
        <span className="legend-lte">LTE reserve cumulative</span>
        <span className="legend-forecast">VPS forecast</span>
      </div>
      <div className="dashboard-chart-wrap">
        <div className="chart-scale"><span>{compactBytes(max)}</span><span>{compactBytes(max / 2)}</span><span>0</span></div>
        <svg className="dashboard-line-chart usage-chart" viewBox="0 0 100 58" role="img" aria-label="Traffic usage chart" preserveAspectRatio="none">
          <path className="area-vps" d={areaPath(points, "vpsBytes", max, 100, 54)} />
          <path className="area-lte" d={areaPath(points, "lteBytes", max, 100, 54)} />
          <path className="line-vps" d={linePath(points, "vpsBytes", max, 100, 54)} />
          <path className="line-lte" d={linePath(points, "lteBytes", max, 100, 54)} />
          <path className="line-forecast" d={linePath(points, "vpsForecastBytes", max, 100, 54)} />
        </svg>
      </div>
      <div className="chart-axis-labels">{labels.map((point) => <span key={point.day}>{point.label}</span>)}</div>
      <p className="chart-note">{note || "Forecast is based on prepared traffic evidence."}</p>
    </section>
  );
}

export default async function Dashboard({ searchParams }: { searchParams?: SearchParams }) {
  const filters = await filtersFromSearchParams(searchParams);
  const model = buildDashboardModel(filters);
  const channelTraffic = channelTrafficForPeriod(filters.period || "today");
  const channelHistory = recentChannelTraffic();
  const total = model.totals.observedBytes;
  const maxChannel = Math.max(1, ...channelTraffic.map(row => row.bytes));
  const { periodLabel, windowLabel } = model.totals;
  const trafficWindow = periodLabel && windowLabel?.toLowerCase().startsWith(periodLabel.toLowerCase())
    ? windowLabel
    : [periodLabel, windowLabel].filter(Boolean).join(" · ");
  const trafficWindowText = trafficWindow || "today, window not observed";
  const analytics = model.dashboardAnalytics || {};
  const observedFlowRows = [...(model.flows || [])]
    .filter((row) => observedBytes(row) > 0)
    .sort((a, b) => observedBytes(b) - observedBytes(a));
  const inventoryTopClients = rankPreparedClients(
    Array.isArray(analytics.topClients) && analytics.topClients.length ? analytics.topClients : model.devices || [],
    5
  );
  const topDestinations = topPreparedRows(analytics.topDestinations, 10).length
    ? topPreparedRows(analytics.topDestinations, 10)
    : groupDashboardDestinations(observedFlowRows.filter((row) => !isServiceEvidenceRow(row)), 10);
  const topApps = topPreparedRows(analytics.topAppFamilies, 5).length
    ? topPreparedRows(analytics.topAppFamilies, 5)
    : groupAppFamiliesFromRows(observedFlowRows, 5);
  const serviceTraffic = topPreparedRows(analytics.serviceBackgroundTraffic, 10).length
    ? topPreparedRows(analytics.serviceBackgroundTraffic, 10)
    : groupDashboardDestinations(observedFlowRows.filter(isServiceEvidenceRow), 10);
  const needsAttribution = groupAttributionRows(
    observedFlowRows.filter(isNeedsAttributionRow),
    10
  );
  const latestDecisions = observedFlowRows
    .filter((row) => destinationSection(row) === "client" && hasDashboardDestination(row))
    .slice(0, 10);
  const intelligenceSummary = analytics.intelligenceSummary || trafficIntelSummary(observedFlowRows);

  return (
    <ConsoleShell active="/" model={model} filters={filters}>
      <div className="dashboard-analytics">
        <div className="dashboard-hero">
          <TrafficTodayChart points={analytics.trafficToday?.points || []} />
          <RouteSplit observed={total} viaVps={model.totals.viaVpsBytes} direct={model.totals.directBytes} windowLabel={trafficWindowText} />
        </div>
        <section className="card dashboard-channels">
          <div className="dashboard-card-head">
            <h2>Traffic by channel</h2>
            <a className="dashboard-card-link" href={`/channels?period=${filters.period || "today"}`}>Open all <ArrowUpRight size={14} aria-hidden="true" /></a>
          </div>
          {channelTraffic.length ? <div className="dashboard-channel-list">{channelTraffic.map((row, index) => (
            <div key={row.channel}>
              <span>{row.channel}</span>
              <strong>{bytes(row.bytes)}</strong>
              <i><b style={{ width: `${100 * row.bytes / maxChannel}%`, minWidth: row.bytes ? 1 : 0, background: channelColors[index % channelColors.length] }} /></i>
            </div>
          ))}</div> : <EmptyState title="No channel traffic observed" />}
          <p>Client traffic evidence may include estimates. Only the period filter applies. VPS totals are measured separately.</p>
          <details>
            <summary>Channels and top clients · Last 30 days</summary>
            <p>Older history may be incomplete or assigned to the wrong interval. New measurements start when collection is enabled. Completed Channel D sessions are recorded when they close.</p>
            <h3>Top client profiles</h3>
            {channelHistory.clients.length ? <div className="detail-list">{channelHistory.clients.map((row) => (
              <div className="detail-row" key={row.client}><span>{row.label || row.client}</span><strong>{bytes(row.bytes)}</strong></div>
            ))}</div> : <p>No client traffic observed</p>}
            <h3>Daily channel history</h3>
            {channelHistory.daily.length ? <div className="detail-list">{channelHistory.daily.map((row) => (
              <div className="detail-row" key={`${row.day}:${row.channel}`}><span>{row.day} · {row.channel}</span><strong>{bytes(row.bytes)}</strong></div>
            ))}</div> : <p>No channel history observed</p>}
          </details>
        </section>
        <div className={topDestinations.length > 6 ? "dashboard-rank-grid" : "dashboard-rank-grid short-rankings"}>
          <RankedClients rows={inventoryTopClients} />
          <RankedDestinations rows={topDestinations} />
          <RankedApps rows={topApps} />
        </div>
        <div className="grid cards dashboard-status">
          {model.statusCards.map((card) => (
            <section className="card" key={card.label}>
              <h3>{card.label}</h3>
              <StatusBadge value={card.status} />
              <p>{card.detail}</p>
            </section>
          ))}
        </div>

        <section className="card">
          <div className="toolbar">
            <h2>Traffic Intelligence Summary</h2>
            <Link className="muted-button" href="/intelligence">Open review</Link>
          </div>
          <div className="grid cards intelligence-summary-grid">
            <MetricCard label="Client traffic" value={bytes(intelligenceSummary.client_observed)} detail="user-facing or encrypted client evidence" />
            <MetricCard label="Service/system" value={bytes(intelligenceSummary.service_system)} detail="OS/app background that is usually allowed" />
            <MetricCard label="Analytics/trackers" value={bytes(intelligenceSummary.privacy_risk)} detail={`${intelligenceSummary.block_candidate} block candidates`} />
            <MetricCard label="CDN/shared infra" value={bytes(intelligenceSummary.shared_infra)} detail="monitor; do not block by IP alone" />
            <MetricCard label="Unknown/review" value={bytes(intelligenceSummary.unknown_review)} detail={`${intelligenceSummary.ask_user} ask-user rows`} />
          </div>
        </section>

        <div className="dashboard-evidence">
          {analytics.trafficReconciliation && <section className="card">
            <h2>Traffic accounting coverage</h2>
            <p>Totals and rankings use client volumes. Destination evidence covers a separately measured subset.</p>
            <div className="detail-list">
              <div className="detail-row"><span>Router summary · LAN and Home Reality</span><strong>{analytics.trafficReconciliation.summaryBytes === null ? "Not observed" : bytes(analytics.trafficReconciliation.summaryBytes)}</strong></div>
              <div className="detail-row"><span>Prepared client evidence</span><strong>{bytes(analytics.trafficReconciliation.clientEvidenceBytes)}</strong></div>
              <div className="detail-row"><span>Destination evidence</span><strong>{bytes(analytics.trafficReconciliation.destinationEvidenceBytes)}</strong></div>
            </div>
          </section>}
          <section className="card">
            <div className="toolbar">
              <h2>Operator overview</h2>
              <span className={`freshness freshness-${model.freshnessStatus}`}>{model.freshnessStatus}</span>
            </div>
            <div className="detail-list">
              <div className="detail-row"><span>Latest snapshot</span><strong>{model.freshnessMinutes === null ? "n/a" : `${model.freshnessMinutes}m ago`}</strong></div>
              <div className="detail-row"><span>Collector run</span><strong>{model.collectorRun ? `${model.collectorRun.ok_count}/${Number(model.collectorRun.ok_count || 0) + Number(model.collectorRun.error_count || 0)} ok` : "n/a"}</strong></div>
              <div className="detail-row"><span>Open alerts</span><strong>{model.alerts.length}</strong></div>
              <div className="detail-row"><span>Route split</span><strong>{formatShare(model.totals.viaVpsBytes, total)} VPS / {formatShare(model.totals.directBytes, total)} direct</strong></div>
            </div>
          </section>
        </div>
        <section className="card compact-warnings">
          <h2>Warnings</h2>
          {model.alerts.length === 0 ? (
            <EmptyState title="No active warnings" />
          ) : (
            <div className="detail-list">
              {model.alerts.slice(0, 8).map((alert, idx) => (
                <div className="detail-row" key={idx}>
                  <span>
                    {alert.title}
                    {alert.detail ? <small className="subtle block-detail">{alert.detail}</small> : null}
                  </span>
                  <strong>{alert.severity}</strong>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="card">
          <div className="toolbar">
            <h2>Client traffic snapshot rows</h2>
            <span className="subtle">{trafficWindowText}, sorted by volume</span>
          </div>
          {latestDecisions.length === 0 ? (
            <EmptyState title="No client traffic rows" />
          ) : (
            <table className="table">
              <thead>
                <tr><th>Client</th><th>Destination</th><th>Route</th><th>Traffic</th><th>Period</th><th>Confidence</th></tr>
              </thead>
              <tbody>
                {latestDecisions.map((row, idx) => (
                  <tr key={idx}>
                    <td>{row.client || row.channel || "n/a"}</td>
                    <td><Link title="Search today’s flows for this destination" href={`/traffic?search=${encodeURIComponent(trafficDisplayDestination(row))}`}>{trafficDisplayDestination(row)}</Link></td>
                    <td><RouteBadge value={row.route} /></td>
                    <td>{bytes(observedBytes(row))}<small className="subtle block-detail">{row.connections || 0} sessions</small></td>
                    <td>{trafficWindowText}</td>
                    <td><ConfidenceBadge value={row.confidence} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <div className="dashboard-evidence traffic-evidence">
          <section className="card">
            <div className="toolbar">
              <h2>Service/background traffic</h2>
              <Link className="muted-button" href="/traffic?trafficClass=service_background">Open service</Link>
            </div>
            {serviceTraffic.length === 0 ? (
              <EmptyState title="No service/background traffic rows" />
            ) : (
              <div className="detail-list">
                {serviceTraffic.map((row, idx) => (
                  <div className="detail-row" key={idx}>
                    <span>{trafficDisplayDestination(row)}</span>
                    <strong>{bytes(observedBytes(row))} <RouteBadge value={row.route} /></strong>
                  </div>
                ))}
              </div>
            )}
          </section>
          <section className="card">
            <div className="toolbar">
              <h2>Needs attribution</h2>
              <Link className="muted-button" href="/traffic?trafficClass=unclassified">Open unknown</Link>
            </div>
            {needsAttribution.length === 0 ? (
              <EmptyState title="No unclassified traffic rows" />
            ) : (
              <div className="detail-list">
                {needsAttribution.map((row, idx) => (
                  <div className="detail-row" key={idx}>
                    <span>
                      {trafficDisplayDestination(row)}
                      {row.attributionDetail ? <small className="subtle block-detail">{row.attributionDetail}</small> : null}
                    </span>
                    <strong>{bytes(observedBytes(row))} <RouteBadge value={row.route} /></strong>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <div className="grid two">
          <section className="card">
            <div className="toolbar">
              <h2>Route topology</h2>
              <span className="subtle">logical view</span>
            </div>
            <div className="topology-strip">
              <span>Client</span><i /><span>Router</span><i className={model.totals.viaVpsBytes > 0 ? "active" : ""} /><span>VPS</span><i className={model.totals.viaVpsBytes > 0 ? "active" : ""} /><span>Internet</span>
            </div>
            <div className="topology-strip direct">
              <span>Client</span><i /><span>Router</span><i className={model.totals.directBytes > 0 ? "active direct" : ""} /><span>Direct</span><i /><span>Internet</span>
            </div>
          </section>
          <section className="card">
            <div className="toolbar">
              <h2>Operator Actions</h2>
              <span className="subtle">read-only safe entrypoints</span>
            </div>
            <div className="operator-actions">
              <Link className="muted-button" href="/live">Open Live mode</Link>
              <Link className="muted-button" href="/health">Review alarms</Link>
              <Link className="muted-button" href="/catalog">Review catalog</Link>
              <Link className="muted-button" href="/reports">LLM-safe report</Link>
            </div>
          </section>
        </div>
      </div>
    </ConsoleShell>
  );
}
