import { trafficDisplayDestination } from "@/lib/traffic-window.mjs";

type ServiceEventDisplay = {
  id: string;
  timestamp: string;
  eventType: string;
  origin: string;
  destination: string;
  client: string;
  channel: string;
  route: string;
};

export type ServiceEventsPayload = {
  view: "service";
  events: ServiceEventDisplay[];
  pagination: { total: number; page: number; pageSize: number; totalPages: number };
};

export function serviceEventDisplay(row: Record<string, any>): ServiceEventDisplay {
  return {
    id: row.id,
    timestamp: row.display_ts_utc || row.event_ts_utc || row.occurred_at || "",
    eventType: row.event_type || "event",
    origin: row.origin || row.client || "System",
    destination: trafficDisplayDestination(row),
    client: row.client || row.client_ip || "service/background",
    channel: row.channel || "Unknown",
    route: row.route || "Unknown",
  };
}
