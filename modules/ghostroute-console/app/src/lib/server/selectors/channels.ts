import type { ConsoleFilters } from "../types";
import { channelAppsForPeriod, channelClientsForPeriod, channelTrafficForPeriod, getChannelHealthRows, recentChannelTraffic } from "../selectors";

export function channelOverview(filters: ConsoleFilters, params: Record<string, string | string[] | undefined>) {
  const sort = typeof params.sort === "string" ? params.sort : "traffic";
  const view = typeof params.view === "string" ? params.view : "overview";
  const period = ["today", "week", "month", "last7", "last30"].includes(filters.period || "") ? filters.period! : "today";
  const traffic = channelTrafficForPeriod(period);
  const health = getChannelHealthRows();
  const channel = traffic.some(row => row.channel === filters.channel) || health.some(row => row.label === filters.channel) ? filters.channel : "all";
  const clients = channelClientsForPeriod(period);
  const client = filters.client || "all";
  return {
    period, channel, client, search: filters.search, sort, view, health, traffic, clients,
    apps: view === "apps" ? channelAppsForPeriod(period, { channel, client, search: filters.search }) : [],
    daily: view === "history" ? recentChannelTraffic(client, period).daily : [],
  };
}
