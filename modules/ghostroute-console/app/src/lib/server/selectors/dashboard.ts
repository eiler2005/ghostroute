export { buildDashboardModel, channelTrafficForPeriod, preparedDashboard, recentChannelTraffic } from "../selectors";
import { networkOverview } from "../../network-boundary.mjs";
import { getDb } from "../store";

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
