"use client";

import { useEffect, useState } from "react";
import { ChannelBadge, EmptyState, Pagination, RouteBadge, timeWithMillis } from "@/components/Widgets";

export type ServiceEventsPayload = {
  view: "service";
  events: Array<{
    id: string;
    timestamp: string;
    eventType: string;
    origin: string;
    destination: string;
    client: string;
    channel: string;
    route: string;
  }>;
  pagination: { total: number; page: number; pageSize: number; totalPages: number };
};

type LoadState =
  | { status: "loading" | "error" }
  | { status: "ready"; payload: ServiceEventsPayload };

function isServiceEventsPayload(value: unknown): value is ServiceEventsPayload {
  const { view, events, pagination } = (value ?? {}) as Partial<ServiceEventsPayload>;
  if (view !== "service" || !Array.isArray(events) || !pagination) return false;
  const { total, page, pageSize, totalPages } = pagination;
  return [total, page, pageSize, totalPages].every(Number.isInteger)
    && page > 0 && pageSize > 0 && totalPages > 0
    && events.length <= total && events.length <= pageSize
    && events.every(row => row && [
      row.id, row.timestamp, row.eventType, row.origin,
      row.destination, row.client, row.channel, row.route,
    ].every(field => typeof field === "string"));
}

export function ServiceEvents({ href, extraParams }: {
  href: string;
  extraParams: Record<string, string | number | undefined>;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    const request = new AbortController();
    const timeout = window.setTimeout(() => {
      request.abort();
      setState({ status: "error" });
    }, 15_000);
    async function load() {
      try {
        const response = await fetch(href, { cache: "no-store", signal: request.signal });
        if (!response.ok) throw new Error("Service events request failed");
        const payload: unknown = await response.json();
        if (!isServiceEventsPayload(payload)) throw new Error("Invalid service events response");
        if (!request.signal.aborted) setState({ status: "ready", payload });
      } catch {
        if (!request.signal.aborted) setState({ status: "error" });
      } finally {
        window.clearTimeout(timeout);
      }
    }
    void load();
    return () => {
      window.clearTimeout(timeout);
      request.abort();
    };
  }, [href, attempt]);

  const result = state.status === "ready" ? state.payload : undefined;
  return (
    <section className="card live-stream-card service-events-card">
      <div className="live-stream-toolbar">
        <div className="live-stream-title">
          <h2>Service/background live events</h2>
          {result && <span>showing {result.events.length} of {result.pagination.total}</span>}
        </div>
      </div>
      <div className="live-stream-meta">System and background activity is separated from client events.</div>
      {state.status === "loading" && <p role="status">Loading service/background events…</p>}
      {state.status === "error" && (
        <div className="live-card-footer">
          <p role="alert">Could not load service/background events.</p>
          <button type="button" className="muted-button" onClick={() => {
            setState({ status: "loading" });
            setAttempt(attempt + 1);
          }}>Retry</button>
        </div>
      )}
      {result && <>
        {result.events.length === 0 ? <EmptyState title="No service/background events" /> : (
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
                {result.events.map(row => (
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
          <Pagination
            basePath="/live"
            pageParam="servicePage"
            pageSizeParam="servicePageSize"
            {...result.pagination}
            extraParams={extraParams}
          />
        </div>
      </>}
    </section>
  );
}
