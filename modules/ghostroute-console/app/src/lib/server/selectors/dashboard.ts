export { buildDashboardModel, channelTrafficForPeriod, preparedDashboard, recentChannelTraffic } from "../selectors";
import { preparedDashboard, preparedProfileActivity } from "../selectors";
import { profileUsage } from "../../client-usage.mjs";
import type { ConsoleFilters } from "../types";
import { networkOverview } from "../../network-boundary.mjs";
import { getDb } from "../store";

// Keep the already ranked byte samples separate from authenticated connections.
// Both snapshots are cached, and neither needs raw flow or DNS queries.
export function trafficLeaders({ period = "today", trafficClass = "all" }: ConsoleFilters) {
  const saved = preparedDashboard(period, trafficClass);
  const analytics = saved?.dashboardAnalytics;
  const profiles = preparedProfileActivity(period)?.profiles || [];
  const events = profileUsage(profiles.flatMap((p: { groups: unknown[] }) => p.groups),
    { view: "apps", filters: { trafficClass } });
  return {
    apps: (analytics?.topAppFamilies || []).slice(0, 3),
    destinations: (analytics?.topDestinations || []).slice(0, 3),
    detailBytes: saved?.detailCoverage?.detailBytes,
    connections: events.rows.slice(0, 3),
  };
}

type BoundaryReading = {
  status: "observed" | "partial" | "unavailable";
  total_bytes: number | null;
  rx_bytes: number | null;
  tx_bytes: number | null;
  from: string | null;
  to: string | null;
};

export function networkBoundaryForPeriod(period = "today") {
  return networkOverview(getDb(), period) as {
    period: "today" | "week" | "month";
    days: number;
    unprofiledIngressBytes: number | null;
    internet: BoundaryReading;
    local: BoundaryReading;
  };
}
