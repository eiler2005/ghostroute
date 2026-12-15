export { buildDashboardModel, channelCoverageForPeriod, channelTrafficForPeriod, recentChannelTraffic } from "../selectors";
import { networkBoundary } from "../../network-boundary.mjs";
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
  return networkBoundary(getDb(), period) as {
    period: "today" | "week" | "month";
    days: number;
    internet: BoundaryReading;
    local: BoundaryReading;
  };
}
