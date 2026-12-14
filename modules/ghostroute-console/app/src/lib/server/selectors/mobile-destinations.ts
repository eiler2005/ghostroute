import { dashboardRankings } from "../../dashboard-view.mjs";
import { preparedDashboard } from "../selectors";

export function mobileDestinations() {
  // Reuse the cached daily window already read for channel traffic. Avoid
  // loading the desktop shell, history or unrelated rankings on mobile.
  const snapshot = preparedDashboard("today", "all");
  const topDestinations = snapshot?.dashboardAnalytics?.topDestinations;
  const evidence = Array.isArray(topDestinations) && topDestinations.length
    ? { dashboardAnalytics: { topDestinations } }
    : { flows: snapshot?.flows };
  return {
    rows: dashboardRankings(evidence, snapshot?.detailCoverage?.detailBytes).topDestinations.slice(0, 5),
    flowAttribution: snapshot?.flowAttribution,
  };
}
