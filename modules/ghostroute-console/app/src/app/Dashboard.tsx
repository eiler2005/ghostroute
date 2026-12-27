import { ClientExplorer } from "@/app/preview/ClientExplorer";
import { Signals, Overview, PreviewGroup } from "@/app/preview/Overview";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { channelColors } from "@/lib/channel-colors";
import { ConsoleShell } from "@/components/ConsoleShell";
import { FlowSample, NetworkTraffic } from "@/components/NetworkTraffic";
import { networkBoundaryForPeriod } from "@/lib/server/selectors/dashboard";
import { bytes, compactBytes, ConfidenceBadge, EmptyState, MetricCard, RouteBadge, StatusBadge } from "@/components/Widgets";
import { dashboardView } from "@/lib/server/selectors/dashboard-view";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { trafficDisplayDestination } from "@/lib/traffic-window.mjs";
import { routeSplitLabel } from "@/lib/route-split-label.mjs";

function formatShare(value: number, total: number) {
  if (!total) return "—";
  const percent = 100 * value / total;
  return percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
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
        <h2>Client traffic today</h2>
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
          <svg className="traffic-traces" viewBox="0 0 100 54" role="img" aria-label="Client traffic today chart" preserveAspectRatio="none">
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

function RouteSplit({ observed, viaVps, direct, unknown, windowLabel, children }: {
  observed: number;
  viaVps: number;
  direct: number;
  unknown: number;
  windowLabel: string;
  children: React.ReactNode;
}) {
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
      <div className="split-total"><strong>{bytes(observed)}</strong><span>Device and profile counters</span></div>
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
      {children}
    </section>
  );
}

function RankedClients({ rows }: { rows: Array<Record<string, any>> }) {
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
                <strong>{compactBytes(row.bytes)}</strong><span>{row.sharePct || 0}%</span>
                <small title="Traffic without route evidence cannot be attributed to VPS or direct">{routeSplitLabel(row.viaVpsBytes, row.directBytes, row.unknownBytes, compactBytes)}</small>
                <i><b style={{ width: `${row.relativePct}%` }} /></i>
              </div>
              <span className="rank-status" title="Traffic observed; see Channels for runtime health">Observed</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

type DetailCoverage = { detailBytes: number; destinationBytes: number; appBytes: number };
type EvidenceProps = { rows: Array<Record<string, any>>; coverage?: DetailCoverage };

function DetailSummary({ coverage, apps = false }: { coverage?: DetailCoverage; apps?: boolean }) {
  if (!coverage?.detailBytes) return <p className="subtle">Flow coverage unavailable for this window.</p>;
  const matched = apps ? coverage.appBytes : coverage.destinationBytes;
  return (
    <p className="subtle rank-coverage" data-detail-bytes={coverage.detailBytes}>
      <strong>{compactBytes(matched)} of {compactBytes(coverage.detailBytes)}</strong>
      {apps ? " matched to apps" : " with a destination label"} · {formatShare(matched, coverage.detailBytes)}
      <span>{apps
        ? "Shares use all sampled flow bytes. Unmatched traffic stays unassigned. Device counters are separate."
        : "Shares include flows without a name. Bars compare the listed destinations."}</span>
    </p>
  );
}

function RankedDestinations({ rows, coverage }: EvidenceProps) {
  return (
    <section className="card dashboard-rank-card dashboard-destinations">
      <div className="dashboard-card-head">
        <h2>Top destinations</h2>
        <Link className="dashboard-card-link" href="/traffic">Open all <ArrowUpRight size={14} aria-hidden="true" /></Link>
      </div>
      <DetailSummary coverage={coverage} />
      {rows.length === 0 ? <EmptyState title="No attributed destinations in collected detail" /> : (
        <div className="dashboard-rank-list">
          {rows.map((row) => (
            <div className="dashboard-rank-row destination-row" key={row.key || row.label}>
              <span className="rank-index">{row.rank}</span>
              <div className="rank-title"><strong title={row.label}>{row.label}</strong><small title={row.detail}>{row.detail || "not observed"}</small></div>
              <RouteBadge value={row.route} />
              <div className="rank-meter">
                <strong>{compactBytes(row.bytes)}</strong><span data-bytes={row.bytes}>{row.sharePct === null ? "—" : formatShare(row.sharePct, 100)}</span>
                <small>VPS {compactBytes(row.viaVpsBytes || 0)} · Direct {compactBytes(row.directBytes || 0)} · Unknown {compactBytes(row.unknownBytes || 0)}</small>
                <i><b style={{ width: `${row.relativePct}%` }} /></i>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function RankedApps({ rows, coverage, href }: EvidenceProps & { href: string }) {
  return (
    <section className="card dashboard-rank-card">
      <div className="dashboard-card-head">
        <h2>Top app families</h2>
        <Link className="dashboard-card-link" href={href}>Open Apps</Link>
      </div>
      <DetailSummary coverage={coverage} apps />
      {rows.length === 0 ? <EmptyState title="No attributed applications in collected detail" /> : (
        <div className="dashboard-rank-list">
          {rows.map((row) => (
            <div className="dashboard-rank-row destination-row" key={row.app_family}>
              <span className="rank-index">{row.rank}</span>
              <div className="rank-title">
                <strong title={row.app_family}>{row.app_family}</strong>
                <small>{(row.sample_domains || []).slice(0, 3).join(", ") || row.app_category || "not observed"}</small>
              </div>
              <RouteBadge value={row.route} />
              <div className="rank-meter">
                <strong>{compactBytes(row.bytes)}</strong><span data-bytes={row.bytes}>{row.sharePct === null ? "—" : formatShare(row.sharePct, 100)}</span>
                <small>App match · {row.app_confidence || "estimated"}</small>
                <i><b style={{ width: `${row.relativePct}%` }} /></i>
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

export default async function Dashboard({ searchParams, preview = false }: { searchParams?: SearchParams; preview?: boolean }) {
  const filters = await filtersFromSearchParams(searchParams);
  const {
    model, analytics, channelTraffic, channelHistory, trafficWindowText, todayPoints, detailCoverage, flowCoverage, appsHref,
    inventoryTopClients, topDestinations, topApps, serviceTraffic, needsAttribution,
    latestDecisions, intelligenceSummary,
  } = dashboardView(filters);
  const total = model.totals.observedBytes;
  const params = (await searchParams) || {};
  const device = typeof params.device === "string" ? params.device : undefined;
  const boundary = networkBoundaryForPeriod(filters.period || "today");
  const warnings = (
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
  );

  return (
    <ConsoleShell active="/" model={model} filters={filters} preview={preview} keep={preview ? { device } : undefined}>
      <div className="dashboard-analytics">
        {preview ? <>
          <Signals model={model}>{warnings}</Signals>
          <Overview boundary={boundary} total={total} coverage={flowCoverage} />
        </> : <NetworkTraffic boundary={boundary} />}
        <div className="dashboard-hero">
          <TrafficTodayChart points={todayPoints} />
          <RouteSplit observed={total} viaVps={model.totals.viaVpsBytes} direct={model.totals.directBytes} unknown={model.totals.unknownBytes} windowLabel={trafficWindowText}>
            <FlowSample coverage={flowCoverage} preparedAt={model.generatedAt} />
          </RouteSplit>
        </div>
        <section id={preview ? "channels" : undefined} className="card dashboard-channels">
          <div className="dashboard-card-head">
            <h2>Traffic by channel</h2>
            <a className="dashboard-card-link" href={`/channels?period=${filters.period || "today"}`}>Open all <ArrowUpRight size={14} aria-hidden="true" /></a>
          </div>
          {channelTraffic.length ? <div className="dashboard-channel-list">{channelTraffic.map((row, index) => (
            <div key={row.channel}>
              <span>{row.channel}</span>
              <strong>{bytes(row.bytes)}</strong>
              <i><b style={{ width: `${row.relativePct}%`, minWidth: row.bytes ? 1 : 0, background: channelColors[index % channelColors.length] }} /></i>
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
        {preview && <ClientExplorer params={params} filters={filters} />}
        <PreviewGroup enabled={preview} title="Traffic rankings" subtitle="Clients · Destinations · Apps" id="rankings" open>
        <div className={topDestinations.length > 6 ? "dashboard-rank-grid" : "dashboard-rank-grid short-rankings"}>
          <RankedClients rows={inventoryTopClients} />
          <RankedDestinations rows={topDestinations} coverage={detailCoverage} />
          <RankedApps rows={topApps} coverage={detailCoverage} href={appsHref} />
        </div>
        </PreviewGroup>
        <PreviewGroup enabled={preview} title="System health" subtitle="Runtime checks" id="system" open>
        <div className="grid cards dashboard-status">
          {model.statusCards.map((card) => (
            <section className="card" key={card.label}>
              <h3>{card.label}</h3>
              <StatusBadge value={card.status} />
              <p>{card.detail}</p>
            </section>
          ))}
        </div>

        </PreviewGroup>
        <PreviewGroup enabled={preview} title="Traffic intelligence" subtitle="Classification · Accounting · Collector" >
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
            <p>Client totals and flow samples can overlap. Either can be larger. Destination coverage uses the flow sample alone.</p>
            <div className="detail-list">
              <div className="detail-row"><span>Router summary · LAN and Home Reality</span><strong>{analytics.trafficReconciliation.summaryBytes === null ? "Not observed" : bytes(analytics.trafficReconciliation.summaryBytes)}</strong></div>
              <div className="detail-row"><span>Prepared client evidence</span><strong>{bytes(analytics.trafficReconciliation.clientEvidenceBytes)}</strong></div>
              <div className="detail-row">
                <span>Flow sample including unlabelled traffic</span>
                <strong>{analytics.trafficReconciliation.destinationEvidenceBytes == null
                  ? "Not observed" : bytes(analytics.trafficReconciliation.destinationEvidenceBytes)}</strong>
              </div>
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
        </PreviewGroup>
        {!preview && warnings}
        <PreviewGroup enabled={preview} title="Connection details" subtitle="Recent flows · Background · Unclassified" >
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
                    <td>{bytes(row.bytes)}<small className="subtle block-detail">{row.connections || 0} sessions</small></td>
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
                    <strong>{bytes(row.bytes)} <RouteBadge value={row.route} /></strong>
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
                    <strong>{bytes(row.bytes)} <RouteBadge value={row.route} /></strong>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        </PreviewGroup>
        <PreviewGroup enabled={preview} title="Operator tools" subtitle="Topology · Actions" >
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
        </PreviewGroup>
      </div>
    </ConsoleShell>
  );
}
