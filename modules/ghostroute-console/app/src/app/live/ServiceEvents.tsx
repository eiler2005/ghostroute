import { ChannelBadge, EmptyState, Pagination, RouteBadge, timeWithMillis } from "@/components/Widgets";
import type { ServiceEventsPayload } from "./service-display";

export type { ServiceEventsPayload } from "./service-display";

export function ServiceEvents({ events, total, page, pageSize, hasMore, extraParams }: {
  events: ServiceEventsPayload["events"];
  total: number | null;
  page: number;
  pageSize: number;
  hasMore: boolean;
  extraParams: Record<string, string | number | undefined>;
}) {
  function exactHref(nextPage: number) {
    const search = new URLSearchParams({ servicePage: String(nextPage), servicePageSize: String(pageSize) });
    for (const [key, value] of Object.entries(extraParams)) {
      if (value !== undefined && value !== "") search.set(key, String(value));
    }
    return `/live?${search}#service-events`;
  }

  return (
    <section id="service-events" className="card live-stream-card service-events-card">
      <div className="live-stream-toolbar">
        <div className="live-stream-title">
          <h2>Service/background live events</h2>
          {total === null
            ? events.length > 0 && <span>showing latest {events.length} matches</span>
            : <span>showing {events.length} of {total}</span>}
        </div>
      </div>
      <div className="live-stream-meta">System and background activity is separated from client events.</div>
      {events.length === 0 ? (
        <EmptyState
          title={total === null ? "No matches in recent events" : "No service/background events"}
          detail={total === null ? "Open the exact view to check the full list." : undefined}
        />
      ) : (
        <div className="live-table-wrap service-table-wrap">
          <table className="live-events-table service-events-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Event</th>
                <th>Route / Destination</th>
                <th>Client</th>
                <th>Channel / Route</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {events.map(row => (
                <tr key={row.id}>
                  <td className="live-col-time">{timeWithMillis(row.timestamp, true)}</td>
                  <td className="live-col-event">
                    <span className={`event-dot event-${row.eventType.split(".")[0]}`} />
                    <strong>{row.eventType}</strong>
                  </td>
                  <td className="live-col-destination">
                    <span>{row.origin}</span>
                    <i>→</i>
                    <strong>{row.destination}</strong>
                  </td>
                  <td className="live-col-client">{row.client}</td>
                  <td className="live-col-route route-stack">
                    <ChannelBadge value={row.channel} />
                    <RouteBadge value={row.route} />
                  </td>
                  <td className="live-col-status status-text-ok">OK</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="live-card-footer">
        {total === null ? (
          <div className="pagination">
            <div>
              <a className="muted-button" href={exactHref(1)}>Show exact total</a>
              {hasMore && <a className="muted-button" href={exactHref(2)}>Next</a>}
            </div>
          </div>
        ) : (
          <Pagination
            basePath="/live"
            page={page}
            pageParam="servicePage"
            pageSizeParam="servicePageSize"
            pageSize={pageSize}
            total={total}
            totalPages={Math.max(1, Math.ceil(total / pageSize))}
            extraParams={extraParams}
          />
        )}
      </div>
    </section>
  );
}
