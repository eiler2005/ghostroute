import { NextRequest, NextResponse } from "next/server";
import { buildLiveModel, listLiveEvents, listLiveFlowPreview } from "@/lib/server/selectors/live";
import { clearDerivedCache } from "@/lib/server/selectors/shell";
import { trafficDisplayDestination } from "@/lib/traffic-window.mjs";
import type { ServiceEventsPayload } from "../../live/ServiceEvents";

export const dynamic = "force-dynamic";
export const revalidate = 60;

function compact({ raw, evidence, evidence_json, ...row }: Record<string, any>) {
  return row;
}

export async function GET(request: NextRequest) {
  const timings: string[] = [];
  function measure<T>(name: string, fn: () => T): T {
    const start = performance.now();
    try { return fn(); } finally { timings.push(`${name};dur=${(performance.now() - start).toFixed(1)}`); }
  }
  const search = request.nextUrl.searchParams;
  if (search.get("fresh") === "1") clearDerivedCache();
  const filters = {
    period: "today",
    route: search.get("route") || "all",
    channel: search.get("channel") || "all",
    confidence: search.get("confidence") || "all",
    trafficClass: search.get("trafficClass") || "all",
    client: search.get("client") || "all",
    search: search.get("search") || "",
  };
  const page = Math.max(1, Number(search.get("page") || 1));
  const pageSize = Math.min(Number(search.get("pageSize") || 50), 500);
  if (search.get("view") === "service") {
    const events = measure("events", () => listLiveEvents({
      page,
      pageSize,
      filters: { ...filters, trafficClass: "service_background" },
    }));
    return NextResponse.json({
      view: "service",
      events: events.rows.map(row => ({
        id: row.id,
        timestamp: row.display_ts_utc || row.event_ts_utc || row.occurred_at || "",
        eventType: row.event_type || "event",
        origin: row.origin || row.client || "System",
        destination: trafficDisplayDestination(row),
        client: row.client || row.client_ip || "service/background",
        channel: row.channel || "Unknown",
        route: row.route || "Unknown",
      })),
      pagination: { total: events.total, page: events.page, pageSize: events.pageSize, totalPages: events.totalPages },
    } satisfies ServiceEventsPayload, {
      headers: { "Cache-Control": "no-store", "Server-Timing": timings.join(", ") },
    });
  }
  // Live is an activity list, matching the lightweight /live and /api/flows views.
  const flows = measure("flows", () => listLiveFlowPreview(filters));
  const model = measure("model", () => buildLiveModel(filters, flows));
  const events = measure("events", () => listLiveEvents({
    page,
    pageSize,
    filters,
  }));
  return NextResponse.json({
    generated_at: model.generatedAt,
    freshness_minutes: model.freshnessMinutes,
    freshness_status: model.freshnessStatus,
    flows: flows.map(compact),
    clients: model.devices.slice(0, 6).map(compact),
    dns: model.dnsQueries.slice(0, 6).map(compact),
    events: events.rows.map(compact),
    route_decisions: [],
    pagination: { total: events.total, page: events.page, pageSize: events.pageSize, totalPages: events.totalPages },
    alerts: model.alerts.slice(0, 5).map(compact),
  }, { headers: { "Server-Timing": timings.join(", ") } });
}
