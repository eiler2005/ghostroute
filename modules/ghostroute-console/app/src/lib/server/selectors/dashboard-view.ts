import { dashboardChannels, dashboardRankings, dashboardTodayPoints } from "../../dashboard-view.mjs";
import { preparedDashboard } from "../selectors";
import type { ConsoleFilters } from "../types";
import { buildDashboardModel, channelTrafficForPeriod, recentChannelTraffic } from "./dashboard";

export function dashboardView(filters: ConsoleFilters) {
  const model = buildDashboardModel(filters);
  const prepared = preparedDashboard(filters.period || "today", filters.trafficClass || "all");
  const detailCoverage = prepared?.detailCoverage;
  const appParams = new URLSearchParams();
  if (filters.period && filters.period !== "today") appParams.set("period", filters.period);
  if (filters.trafficClass && filters.trafficClass !== "all") appParams.set("trafficClass", filters.trafficClass);
  const { periodLabel, windowLabel } = model.totals;
  const trafficWindow = periodLabel && windowLabel?.toLowerCase().startsWith(periodLabel.toLowerCase())
    ? windowLabel
    : [periodLabel, windowLabel].filter(Boolean).join(" · ");
  return {
    model,
    detailCoverage,
    flowCoverage: prepared?.destinationAttributionCoverage,
    appsHref: appParams.size ? "/apps?" + appParams.toString() : "/apps",
    analytics: model.dashboardAnalytics || {},
    trafficWindowText: trafficWindow || "Window not observed",
    todayPoints: dashboardTodayPoints(model, filters, buildDashboardModel),
    channelTraffic: dashboardChannels(channelTrafficForPeriod(filters.period || "today")).parts,
    channelHistory: recentChannelTraffic(),
    ...dashboardRankings(model, detailCoverage?.detailBytes),
  };
}
