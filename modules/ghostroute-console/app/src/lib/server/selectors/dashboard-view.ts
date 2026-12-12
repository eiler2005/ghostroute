import { dashboardChannels, dashboardRankings, dashboardTodayPoints } from "../../dashboard-view.mjs";
import type { ConsoleFilters } from "../types";
import { buildDashboardModel, channelTrafficForPeriod, recentChannelTraffic } from "./dashboard";

export function dashboardView(filters: ConsoleFilters) {
  const model = buildDashboardModel(filters);
  const { periodLabel, windowLabel } = model.totals;
  const trafficWindow = periodLabel && windowLabel?.toLowerCase().startsWith(periodLabel.toLowerCase())
    ? windowLabel
    : [periodLabel, windowLabel].filter(Boolean).join(" · ");
  return {
    model,
    analytics: model.dashboardAnalytics || {},
    trafficWindowText: trafficWindow || "Window not observed",
    todayPoints: dashboardTodayPoints(model, filters, buildDashboardModel),
    channelTraffic: dashboardChannels(channelTrafficForPeriod(filters.period || "today")).parts,
    channelHistory: recentChannelTraffic(),
    ...dashboardRankings(model),
  };
}
