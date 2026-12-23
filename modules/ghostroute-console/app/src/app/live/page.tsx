import Link from "next/link";
import { ConsoleShell } from "@/components/ConsoleShell";
import { LiveStreamPanel } from "@/components/LiveStreamPanel";
import { bytes, ChannelBadge, EmptyState, Pagination, RouteBadge, timeWithMillis } from "@/components/Widgets";
import { listFlowSessions } from "@/lib/server/selectors/traffic";
import { buildLiveModel, listLiveEvents, listLiveServicePreview } from "@/lib/server/selectors/live";
import { todayOnlyFiltersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { boundedPageSize, isMobileRequest } from "@/lib/server/mobile";
import { aggregateDnsInterest, trafficDisplayDestination } from "@/lib/traffic-window.mjs";
import { ServiceEvents } from "./ServiceEvents";
import { serviceEventDisplay } from "./service-display";

function scalar(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function hrefWithParams(path: string, params: Record<string, string | number | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const suffix = search.toString();
  return suffix ? `${path}?${suffix}` : path;
}

export default async function LivePage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const mobile = await isMobileRequest();
  const filters = await todayOnlyFiltersFromSearchParams(Promise.resolve(params));
  const eventsPage = Math.max(1, Number.parseInt(scalar(params.eventsPage) || "1", 10) || 1);
  const eventsPageSize = boundedPageSize(scalar(params.eventsPageSize), { desktop: 50, mobile: 10, min: 10, desktopMax: 500, mobileMax: 10 }, mobile);
  const servicePage = Math.max(1, Number.parseInt(scalar(params.servicePage) || "1", 10) || 1);
  const servicePageSize = boundedPageSize(scalar(params.servicePageSize), { desktop: 50, mobile: 10, min: 10, desktopMax: 500, mobileMax: 10 }, mobile);
  const activityPage = Math.max(1, Number.parseInt(scalar(params.activityPage) || "1", 10) || 1);
  const activityPageSize = boundedPageSize(scalar(params.activityPageSize), { desktop: 50, mobile: 10, min: 10, desktopMax: 150, mobileMax: 10 }, mobile);
  const liveEvents = listLiveEvents({ page: eventsPage, pageSize: eventsPageSize, filters });
  const serviceFilters = { ...filters, trafficClass: "service_background" };
  const previewService = params.servicePage === undefined && params.servicePageSize === undefined
    && (!filters.client || filters.client === "all");
  const serviceEvents = mobile ? null : previewService
    ? listLiveServicePreview({ pageSize: servicePageSize, filters: serviceFilters })
    : listLiveEvents({ page: servicePage, pageSize: servicePageSize, filters: serviceFilters });
  const trafficPage = listFlowSessions({ page: activityPage, pageSize: activityPageSize, maxPageSize: 150, maxRows: 4500, filters, fastList: true });
  const model = buildLiveModel(filters, trafficPage.rows);
  const activeFlows = trafficPage.rows;
  const activeClients = model.devices;
  const dnsRows = aggregateDnsInterest(model.dnsQueries, 8);
  const eventFilterParams = {
    route: filters.route !== "all" ? filters.route : undefined,
    channel: filters.channel !== "all" ? filters.channel : undefined,
    confidence: filters.confidence !== "all" ? filters.confidence : undefined,
    client: filters.client !== "all" ? filters.client : undefined,
    search: filters.search,
  };
  const filterParams = {
    desktop: mobile ? "1" : undefined,
    ...eventFilterParams,
    trafficClass: filters.trafficClass !== "all" ? filters.trafficClass : undefined,
    eventsPageSize,
    servicePageSize: params.servicePageSize === undefined ? undefined : servicePageSize,
    activityPageSize,
  };
  const liveStreamHref = hrefWithParams("/api/live/stream", {
    ...eventFilterParams,
    trafficClass: filters.trafficClass || "all",
    page: liveEvents.page,
    pageSize: liveEvents.pageSize,
  });
  const explicitServicePage = params.servicePage === undefined ? undefined : servicePage;
  const liveEventsPagination = (
    <Pagination
      basePath="/live"
      page={liveEvents.page}
      pageParam="eventsPage"
      pageSizeParam="eventsPageSize"
      pageSize={liveEvents.pageSize}
      total={liveEvents.total}
      totalPages={liveEvents.totalPages}
      extraParams={{ ...filterParams, activityPage: trafficPage.page, servicePage: explicitServicePage }}
    />
  );

  return (
    <ConsoleShell active="/live" model={model} filters={filters}>
      <div className="grid live-kpis">
        <section className="compact-kpi"><h3>Mode</h3><strong className="kpi-pill">SSE</strong><p>events snapshot with polling fallback</p></section>
        <section className="compact-kpi"><h3>Freshness</h3><strong>{model.freshnessMinutes === null ? "n/a" : `${model.freshnessMinutes}m`}</strong><p>{model.freshnessStatus}</p></section>
        <section className="compact-kpi"><h3>Update</h3><strong>~10m</strong><p>Live events refresh cadence</p></section>
        <section className="compact-kpi"><h3>Flows</h3><strong>{trafficPage.total}</strong><p>client activity rows</p></section>
        <section className="compact-kpi"><h3>Clients</h3><strong>{activeClients.length}</strong><p>top observed devices</p></section>
        <section className="compact-kpi"><h3>DNS</h3><strong>{model.dnsQueries.length}</strong><p>DNS-interest rows</p></section>
        <section className="compact-kpi"><h3>Alerts</h3><strong>{model.alerts.length}</strong><p>open signals</p></section>
      </div>

      <div className="live-primary">
        <LiveStreamPanel
          initial={{
            generated_at: model.generatedAt,
            freshness_status: model.freshnessStatus,
            events: liveEvents.rows,
            total_events: liveEvents.total,
            route_decisions: [],
            alerts: model.alerts.slice(0, 20).map(({ raw, ...row }) => row),
          }}
          topPagination={liveEventsPagination}
          visibleCount={eventsPageSize}
          streamHref={liveStreamHref}
        />
        <div className="live-card-footer live-primary-footer">
          {liveEventsPagination}
        </div>
      </div>

      {mobile ? null : <div className="grid two live-secondary-grid">
        <section className="card live-stream-card client-activity-card">
          <div className="live-stream-toolbar">
            <div className="live-stream-title">
              <h2>Client activity summary</h2>
              <span>showing {activeFlows.length} of {trafficPage.total}</span>
            </div>
            <span className="subtle">last update {model.freshnessLabel || "n/a"}</span>
          </div>
          <div className="live-stream-meta">Recent client and traffic summary from the latest snapshots; bytes depend on confidence.</div>
          {activeFlows.length === 0 ? (
            <EmptyState title="No activity snapshot" />
          ) : (
            <div className="live-table-wrap client-activity-table-wrap">
              <table className="live-events-table client-activity-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Client</th>
                    <th>Channel</th>
                    <th>Destination</th>
                    <th>Route</th>
                    <th>Traffic</th>
                    <th>Confidence</th>
                  </tr>
                </thead>
                <tbody>
                  {activeFlows.map((row, idx) => (
                    <tr key={row.id || idx}>
                      <td className="live-col-time">{timeWithMillis(row.display_ts_utc || row.last_seen || row.event_ts_utc || row.event_ts || row.collected_at, true)}</td>
                      <td className="live-col-client" title={row.client}>{row.client}</td>
                      <td className="activity-col-channel"><ChannelBadge value={row.channel} /></td>
                      <td className="live-col-destination" title={trafficDisplayDestination(row)}>
                        <Link href={`/traffic/${encodeURIComponent(row.id || `flow:${idx}`)}`}>{trafficDisplayDestination(row)}</Link>
                      </td>
                      <td className="live-col-route"><RouteBadge value={row.route} /></td>
                      <td className="activity-col-traffic">{bytes(row.bytes || row.total_bytes || 0)}</td>
                      <td className="activity-col-confidence">{row.confidence}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="live-card-footer">
            <Pagination
              basePath="/live"
              page={trafficPage.page}
              pageParam="activityPage"
              pageSizeParam="activityPageSize"
              pageSize={trafficPage.pageSize}
              total={trafficPage.total}
              totalPages={trafficPage.totalPages}
              extraParams={{ ...filterParams, eventsPage: liveEvents.page, servicePage: explicitServicePage }}
            />
          </div>
        </section>

        <aside className="card side-panel">
          <h2>Active clients</h2>
          {activeClients.length === 0 ? (
            <EmptyState title="No active clients" />
          ) : (
            <div className="detail-list">
              {activeClients.map((row) => (
                <div className="detail-row" key={row.id || row.label}>
                  <span>{row.label || row.id}</span>
                  <strong>{bytes(row.total_bytes || 0)}</strong>
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>}

      {serviceEvents && (
        <ServiceEvents
          events={serviceEvents.rows.map(serviceEventDisplay)}
          total={serviceEvents.total}
          page={servicePage}
          pageSize={servicePageSize}
          hasMore={"hasMore" in serviceEvents && serviceEvents.hasMore}
          extraParams={{ ...filterParams, eventsPage: liveEvents.page, activityPage: trafficPage.page }}
        />
      )}

      {mobile ? null : <div className="grid three" style={{ marginTop: 14 }}>
        <section className="card">
          <h2>Topology</h2>
          <div className="live-topology">
            <span>Clients</span>
            <i />
            <span>Router</span>
            <i className="active" />
            <span>VPS</span>
            <i />
            <span>Internet</span>
          </div>
          <div className="detail-list" style={{ marginTop: 12 }}>
            <div className="detail-row"><span>VPS</span><strong>{bytes(model.totals.viaVpsBytes)}</strong></div>
            <div className="detail-row"><span>Direct</span><strong>{bytes(model.totals.directBytes)}</strong></div>
          </div>
        </section>
        <section className="card">
          <h2>DNS interest</h2>
          {dnsRows.length === 0 ? (
            <EmptyState title="No DNS rows" />
          ) : (
            <div className="detail-list">
              {dnsRows.map((row, idx) => (
                <div className="detail-row" key={idx}><span>{row.domain}</span><strong>{row.count}</strong></div>
              ))}
            </div>
          )}
        </section>
        <section className="card">
          <h2>Warnings</h2>
          {model.alerts.length === 0 ? (
            <EmptyState title="No warnings" />
          ) : (
            <div className="detail-list">
              {model.alerts.slice(0, 5).map((row, idx) => (
                <div className="detail-row" key={idx}><span>{row.title}</span><strong>{row.severity}</strong></div>
              ))}
            </div>
          )}
        </section>
      </div>}
    </ConsoleShell>
  );
}
