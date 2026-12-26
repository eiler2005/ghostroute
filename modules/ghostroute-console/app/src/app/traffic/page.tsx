import Link from "next/link";
import { RotateCcw, ScanLine } from "lucide-react";
import { ConsoleShell } from "@/components/ConsoleShell";
import { EmptyState, Pagination, bytes, measuredTrafficBytes, ChannelBadge, ConfidenceBadge, RouteBadge, timeWithMillis } from "@/components/Widgets";
import { FlowDetailPanel } from "@/components/RouteExplanation";
import { TrafficIntelligenceCard } from "@/components/TrafficIntelligenceCard";
import { ReleaseQualityCard } from "@/components/ReleaseQualityCard";
import { buildRouteEvidenceForRow, buildRouteEvidenceSet } from "@/lib/server/evidence";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { getReleaseQualityModel, getTrafficIntelligenceModel } from "@/lib/server/selectors/traffic-intelligence";
import { buildPagedEvidenceContext, listFlowSessions } from "@/lib/server/selectors/traffic";
import { todayOnlyFiltersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { boundedPageSize, isMobileRequest } from "@/lib/server/mobile";
import { destinationEvidence, noisyDomainRule, trafficDisplayDestination, trafficPresentationBytes } from "@/lib/traffic-window.mjs";
import { trafficMeasurement } from "@/lib/traffic-measurement.mjs";
import { trafficClassLabel, trafficIntelligenceFor } from "@/lib/traffic-classification.mjs";

function scalar(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function durationLabel(seconds?: number) {
  const value = Number(seconds || 0);
  if (!value) return "n/a";
  if (value >= 3600) return `${Math.floor(value / 3600)}h ${Math.floor((value % 3600) / 60)}m`;
  if (value >= 60) return `${Math.floor(value / 60)}m ${value % 60}s`;
  return `${value}s`;
}

function riskBadge(value?: string) {
  const risk = String(value || "low");
  return <span className={`badge risk-${risk.toLowerCase()}`}>{risk}</span>;
}

function routeStatus(row: Record<string, any>) {
  const status = String(row.route_status || "").toLowerCase();
  if (status) return status;
  const verification = String(row.route_verification || "").toLowerCase();
  if (verification === "verified_vps" || verification === "verified_direct") return "verified";
  if (verification === "counter_allocated" || verification === "ingress_route_allocated") return "counter_allocated";
  if (verification === "intent_only" || verification === "mismatch") return verification;
  return "unknown";
}

function dnsStatus(row: Record<string, any>) {
  const status = String(row.dns_status || "").toLowerCase();
  if (status) return status;
  const confidence = String(row.dns_link_confidence || "").toLowerCase();
  if (confidence === "no_dns_match") return "no_match";
  if (confidence === "low") return "shared";
  return confidence ? "exact" : "no_match";
}

function EvidenceBadge({ label, value }: { label: string; value?: string }) {
  const normalized = String(value || "unknown").replace(/_/g, " ");
  return <span className="badge evidence-status">{label} · {normalized}</span>;
}

function rowBytes(row: Record<string, any>) {
  return Number(row.bytes || row.total_bytes || 0);
}

function rowPresentationBytes(row: Record<string, any>) {
  return trafficPresentationBytes(row);
}

function compactNumber(value: number) {
  if (value >= 1000) return value.toLocaleString("en-US");
  return String(value);
}

function isIpLiteral(value: unknown) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(String(value || "").trim());
}

function isPseudoTrafficLabel(value: unknown) {
  const text = String(value || "").trim().toLowerCase();
  return !text
    || text === "client"
    || text === "n/a"
    || text === "not observed"
    || text === "unknown destination"
    || text === "ip-only destination"
    || text === "home reality ingress"
    || text.endsWith(" ingress");
}

function flowDomain(row: Record<string, any>) {
  const usable = (value: unknown) => {
    const text = String(value || "").trim();
    if (!text) return "";
    if (isIpLiteral(text)) return "";
    if (isPseudoTrafficLabel(text)) return "";
    return text;
  };
  const candidates = [row.dns_qname, row.sni, row.domain, row.raw?.dns_qname, row.raw?.sni, row.raw?.domain];
  for (const candidate of candidates) {
    const value = String(candidate || "").trim();
    if (value && value.includes(".") && !isIpLiteral(value)) return value;
  }
  const destination = destinationEvidence(row);
  const destinationLabel = usable(destination.label);
  if (destinationLabel) return destinationLabel;
  const display = trafficDisplayDestination(row);
  const displayLabel = usable(display);
  if (displayLabel) return displayLabel;
  const rawDestination = String(row.destination || row.raw?.destination || "").trim();
  if (rawDestination && !isPseudoTrafficLabel(rawDestination) && !isIpLiteral(rawDestination)) return rawDestination;
  return usable(row.destination_ip || row.raw?.destination_ip) || usable(row.matched_rule || row.rule_set || row.policy) || usable(row.channel) || "not observed";
}

function presentationDestination(row: Record<string, any>, destination: ReturnType<typeof destinationEvidence>) {
  if (!isPseudoTrafficLabel(destination.label)) return destination;
  if (String(row.destination || row.raw?.destination || "").toLowerCase().includes("ingress")) {
    return { ...destination, label: "Encrypted ingress traffic", kind: "counter" };
  }
  const domain = flowDomain(row);
  if (domain && !isPseudoTrafficLabel(domain)) {
    const kind = String(row.dns_status || row.dns_link_confidence || "").includes("generic") ? "DNS-linked" : destination.kind;
    return { ...destination, label: domain, kind };
  }
  return destination;
}

function groupedVpsPresentationRows(rows: Array<Record<string, any>>) {
  const grouped = new Map<string, { key: string; label: string; kind: string; bytes: number; factualBytes: number; rows: number }>();
  rows.forEach((row) => {
    const destination = presentationDestination(row, destinationEvidence(row));
    const key = `${destination.kind}:${destination.label}`;
    const current = grouped.get(key) || {
      key,
      label: destination.label,
      kind: destination.kind,
      bytes: 0,
      factualBytes: 0,
      rows: 0,
    };
    current.bytes += rowPresentationBytes(row);
    current.factualBytes += rowBytes(row);
    current.rows += 1;
    grouped.set(key, current);
  });
  return Array.from(grouped.values()).sort((a, b) => b.bytes - a.bytes || b.factualBytes - a.factualBytes);
}

function VolumeBars({ values }: { values: number[] }) {
  const max = Math.max(...values, 0);
  if (!values.length) return null;
  return (
    <svg className="flow-volume-bars" viewBox={`0 0 ${Math.max(values.length, 12) * 4} 24`} preserveAspectRatio="none" aria-hidden="true">
      <title>Relative bytes per row in table order</title>
      <path d={`M0 23h${values.length * 4}`} stroke="var(--line)" strokeWidth="2" strokeDasharray="2.8 1.2" />
      {values.map((value, index) => {
        if (value <= 0) return null;
        const height = 24 * value / max;
        return <rect key={index} x={index * 4} y={24 - height} width="2.8" height={height} rx="0.8" />;
      })}
    </svg>
  );
}

function Donut({ value }: { value: number }) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <svg className="flow-donut" viewBox="0 0 42 42" aria-hidden="true">
      <circle cx="21" cy="21" r="15.5" pathLength="100" />
      <circle cx="21" cy="21" r="15.5" pathLength="100" strokeDasharray={`${pct} ${100 - pct}`} />
      <text x="21" y="22">{pct}%</text>
    </svg>
  );
}

export default async function TrafficPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const mobile = await isMobileRequest();
  const filters = await todayOnlyFiltersFromSearchParams(Promise.resolve(params));
  const diagnostics = scalar(params.diagnostics) === "1";
  const page = Math.max(1, Number.parseInt(scalar(params.page) || "1", 10) || 1);
  const pageSize = boundedPageSize(scalar(params.pageSize), { desktop: 25, mobile: 25, min: 25, desktopMax: 100, mobileMax: 25 }, mobile);
  const trafficPage = listFlowSessions({ page, pageSize, filters, diagnostics, presentationWeight: true, fastList: !diagnostics });
  const rows = trafficPage.rows;
  const model = diagnostics
    ? buildPagedEvidenceContext(filters, rows)
    : buildLightweightShellModel(filters, { flows: rows });
  const evidenceSet = diagnostics
    ? buildRouteEvidenceSet(model, { includeDiagnostics: true, limit: pageSize, fallbackToDiagnostics: true })
    : { evidences: [] };
  const evidences = evidenceSet.evidences;
  const selectedFlowId = scalar(params.flow) || rows[0]?.id || "";
  const selectedRow = rows.find((row) => row.id === selectedFlowId) || rows[0] || null;
  const selectedRowIndex = selectedRow ? rows.indexOf(selectedRow) : 0;
  const selectedRowEvidence = selectedRow ? buildRouteEvidenceForRow(model, selectedRow, selectedRowIndex) : null;
  const evidence = (diagnostics ? evidences.find((item) => item.id === selectedFlowId) || evidences[0] : null) || selectedRowEvidence;
  const selectedId = selectedRow?.id || evidence?.id || selectedFlowId;
  const vpsRows = rows.filter((row) => row.route === "VPS");
  const suspiciousRows = rows.filter((row) => row.route === "Direct" && ["medium", "high"].includes(String(row.risk || ""))).length;
  const unknownRows = rows.filter((row) => !row.destination || row.destination === "unknown destination" || row.route === "Unknown" || row.accounting_bucket).length;
  const totalBytes = rows.reduce((sum, row) => sum + rowBytes(row), 0);
  const totalPresentationBytes = rows.reduce((sum, row) => sum + rowPresentationBytes(row), 0);
  const vpsBytes = vpsRows.reduce((sum, row) => sum + rowBytes(row), 0);
  const vpsPresentationBytes = vpsRows.reduce((sum, row) => sum + rowPresentationBytes(row), 0);
  const vpsShare = totalPresentationBytes ? (vpsPresentationBytes / totalPresentationBytes) * 100 : 0;
  const topVps = groupedVpsPresentationRows(vpsRows).slice(0, 3);
  const filterParams = {
    desktop: mobile ? "1" : undefined,
    route: filters.route !== "all" ? filters.route : undefined,
    channel: filters.channel !== "all" ? filters.channel : undefined,
    confidence: filters.confidence !== "all" ? filters.confidence : undefined,
    trafficClass: filters.trafficClass !== "all" ? filters.trafficClass : undefined,
    client: filters.client !== "all" ? filters.client : undefined,
    search: filters.search,
  };
  const flowHref = (id: string) => {
    const next = new URLSearchParams();
    Object.entries(filterParams).forEach(([key, value]) => {
      if (value) next.set(key, String(value));
    });
    if (diagnostics) next.set("diagnostics", "1");
    next.set("page", String(trafficPage.page));
    next.set("pageSize", String(trafficPage.pageSize));
    next.set("flow", id);
    return `/traffic?${next.toString()}`;
  };
  const modeHref = () => {
    const next = new URLSearchParams();
    Object.entries(filterParams).forEach(([key, value]) => {
      if (value) next.set(key, String(value));
    });
    next.set("page", String(trafficPage.page));
    next.set("pageSize", String(trafficPage.pageSize));
    if (!diagnostics) next.set("diagnostics", "1");
    return `/traffic?${next.toString()}`;
  };

  return (
    <ConsoleShell active="/traffic" model={model} filters={filters} keep={{ diagnostics: diagnostics ? "1" : undefined, pageSize: scalar(params.pageSize) }}>
      <div className="traffic-workbench-heading flow-controls">
        <p>Read-only analysis of prepared flows and routing decisions from the selected snapshot.</p>
        <div className="traffic-workbench-actions">
          <Link className="muted-button" href={mobile ? "/traffic?desktop=1" : "/traffic"}><RotateCcw size={14} /> Reset filters</Link>
          <Link className={`muted-button${diagnostics ? " active" : ""}`} href={modeHref()}><ScanLine size={15} />{diagnostics ? "Traffic only" : "Diagnostics"}</Link>
        </div>
      </div>

      <div className="flow-kpi-grid explorer-metrics">
        <section className="card flow-kpi">
          <span>Active flows</span>
          <strong>{compactNumber(trafficPage.total)} <VolumeBars values={rows.map(rowBytes)} /></strong>
          <small>{diagnostics ? "Traffic and diagnostic rows" : "Traffic rows in this window"}</small>
        </section>
        <section className="card flow-kpi flow-kpi-wide">
          <div>
            <span>Top routed via VPS</span>
            <strong>{bytes(vpsPresentationBytes)}</strong>
            <small>{vpsRows.length} rows · noisy domains weighted · factual {bytes(vpsBytes)}</small>
          </div>
          <div className="flow-vps-breakdown">
            <Donut value={vpsShare} />
            <div>
              {topVps.length ? topVps.map((row) => (
                <small key={row.key} title={`${row.label} · factual ${bytes(row.factualBytes)} · ${row.rows} rows`}>
                  <span>{row.label}</span>
                  <b>{Math.round((row.bytes / Math.max(vpsPresentationBytes, 1)) * 100)}%</b>
                </small>
              )) : <small>No VPS rows on this page</small>}
            </div>
          </div>
        </section>
        <section className={`card flow-kpi${suspiciousRows ? " flow-kpi-danger" : ""}`}>
          <span>Suspicious direct flows</span>
          <strong>{suspiciousRows} <VolumeBars values={rows.map((row) => row.route === "Direct" && ["medium", "high"].includes(String(row.risk || "")) ? rowBytes(row) : 0)} /></strong>
          <small>Elevated risk on this page</small>
        </section>
        <section className={`card flow-kpi${unknownRows ? " flow-kpi-warn" : ""}`}>
          <span>Unknown destinations</span>
          <strong>{unknownRows} <VolumeBars values={rows.map((row) => (!row.destination || row.destination === "unknown destination" || row.route === "Unknown" || row.accounting_bucket) ? rowBytes(row) : 0)} /></strong>
          <small>Need attribution or a DNS link</small>
        </section>
      </div>

      <ReleaseQualityCard {...await getReleaseQualityModel()} />
      {rows.length === 0 ? (
        <section className="card">
          <EmptyState title="No traffic rows" detail="No today's traffic rows match the current filters." />
        </section>
      ) : (
        <div className="traffic-workbench">
          <section className="card live-stream-card route-table-card traffic-stream-card explorer-log">
            <div className="live-stream-toolbar">
              <div className="live-stream-title">
                <h2>{diagnostics ? "Diagnostic evidence" : "Traffic by volume"}</h2>
                <span>{rows.length} rows on this page</span>
              </div>
              <div className="live-stream-actions">
                <div className="dense-top-pager">
                  <Pagination
                    basePath="/traffic"
                    page={trafficPage.page}
                    pageSize={trafficPage.pageSize}
                    total={trafficPage.total}
                    totalPages={trafficPage.totalPages}
                    extraParams={{ ...filterParams, diagnostics: diagnostics ? "1" : undefined }}
                  />
                </div>
              </div>
            </div>
            <div className="live-stream-meta traffic-stream-meta">
              {diagnostics
                ? "Diagnostics mode: technical DNS and route events are visible."
                : `${trafficClassLabel(filters.trafficClass || "all")} flows by volume with policy, route and risk context.`}
            </div>
            <div className="live-stream-meta traffic-stream-meta">
              Latest full snapshot · Less frequent updates · Estimates from counters and logs · hidden system/no-byte evidence: {trafficPage.hiddenCount}
            </div>
            <div className="live-table-wrap traffic-table-wrap explorer-scroll" role="region" aria-label="Flow explorer table" tabIndex={0}>
              <table className="live-events-table traffic-table flow-events-table">
                <thead>
                  <tr>
                    <th className="col-client">Client</th>
                    <th className="col-destination">Site / group</th>
                    <th className="col-route">Route</th>
                    <th className="col-traffic">Traffic</th>
                    <th className="col-channel">Channel</th>
                    <th className="col-time">Time</th>
                    <th className="col-role">Role</th>
                    <th className="col-decision">Decision</th>
                    <th className="col-evidence">Evidence</th>
                    <th className="col-policy">Policy / Rule</th>
                    <th className="col-duration">Duration</th>
                    <th className="col-domain">Domain</th>
                    <th className="col-risk">Risk</th>
                    <th className="col-confidence">Confidence</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const href = flowHref(row.id);
                    const destination = presentationDestination(row, destinationEvidence(row));
                    const noisy = trafficMeasurement(row).bytesMeasured && noisyDomainRule(row);
                    const intel = trafficIntelligenceFor(row);
                    const clientContext = row.device_type || row.trafficClassLabel;
                    const protocol = row.protocol && row.protocol !== "unknown" ? String(row.protocol).toUpperCase() : "";
                    const policy = row.policy || row.rule_set || row.matched_rule || "DEFAULT";
                    const rule = row.matched_rule && row.matched_rule !== policy ? row.matched_rule : "";
                    const detail = rule || (row.outbound && row.outbound !== policy ? `Egress · ${row.outbound}` : "");
                    return (
                      <tr key={row.id} className={`clickable-row ${row.id === selectedId ? "selected" : ""}`}>
                        <td className="col-client" title={row.client}>
                          <a className="row-link row-pair" aria-current={row.id === selectedId ? "true" : undefined} href={href}>
                            <span>{row.client}</span>
                            {clientContext && clientContext !== row.client && <small>{clientContext}</small>}
                          </a>
                        </td>
                        <td className="col-destination" title={`${destination.label} · ${destination.kind}`}>
                          <a className="row-link row-pair destination-cell" href={href}>
                            <span>{destination.label}</span>
                            <small>
                              <span className="evidence-kind">{destination.kind}</span>
                              {protocol && ` · ${protocol}`}
                              {noisy && ` · display ÷${noisy.factor} (${bytes(rowPresentationBytes(row))})`}
                            </small>
                          </a>
                        </td>
                        <td className="col-route"><a className="row-link row-link-with-badges" href={href}><RouteBadge value={row.route} /></a></td>
                        <td className="col-traffic"><a className="row-link row-pair" href={href} title={`${row.connections || 0} connection observations`}>
                          <strong>{measuredTrafficBytes(row)}</strong>
                          <small>{compactNumber(row.connections || 0)} {row.connections === 1 ? "observation" : "observations"}</small>
                        </a></td>
                        <td className="col-channel"><a className="row-link row-link-with-badges" href={href}><ChannelBadge value={row.channel} /></a></td>
                        <td className="col-time"><a className="row-link" href={href}>{timeWithMillis(row.display_ts_utc || row.last_seen || row.event_ts_utc || row.event_ts || row.collected_at, true)}</a></td>
                        <td><a className="row-link row-pair" href={href}>
                          <span>{String(intel.traffic_role || "unknown").replace(/_/g, " ")}</span>
                          <small>{String(intel.dns_category || intel.category || "unknown").replace(/_/g, " ")}</small>
                        </a></td>
                        <td><a className="row-link row-link-with-badges" href={href}>
                          <span className={`badge action-${String(intel.decision_hint || "monitor").replace(/_/g, "-")}`}>{String(intel.decision_hint || "monitor").replace(/_/g, " ")}</span>
                        </a></td>
                        <td className="col-evidence">
                          <a className="row-link row-pair" href={href}>
                            <EvidenceBadge label={row.intended_route || row.route || "Unknown"} value={routeStatus(row)} />
                            <EvidenceBadge label="DNS" value={dnsStatus(row)} />
                          </a>
                        </td>
                        <td className="col-policy" title={[policy, detail].filter(Boolean).join(" · ")}>
                          <a className="row-link row-pair" href={href}>
                            <span>{policy}</span>
                            {detail && <small>{detail}</small>}
                          </a>
                        </td>
                        <td className="col-duration"><a className="row-link" href={href}>{durationLabel(row.duration_seconds)}</a></td>
                        <td className="col-domain" title={flowDomain(row)}><a className="row-link" href={href}>{flowDomain(row)}</a></td>
                        <td className="col-risk"><a className="row-link row-link-with-badges" href={href}>{riskBadge(row.risk)}</a></td>
                        <td className="col-confidence"><a className="row-link row-link-with-badges" href={href}><ConfidenceBadge value={row.confidence} /></a></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="live-card-footer">
              <Pagination
                basePath="/traffic"
                page={trafficPage.page}
                pageSize={trafficPage.pageSize}
                total={trafficPage.total}
                totalPages={trafficPage.totalPages}
                extraParams={{ ...filterParams, diagnostics: diagnostics ? "1" : undefined }}
              />
            </div>
          </section>
          {mobile ? null : <FlowDetailPanel evidence={evidence} />}
        </div>
      )}
      <TrafficIntelligenceCard model={getTrafficIntelligenceModel()} />
    </ConsoleShell>
  );
}
