export {
  listAppDeviceRows,
  listAppFamilyRows,
  listClientAppFamilies,
  listClientSiteEvidence,
} from "../selectors";

import { listAppDeviceRows, listAppFamilyRows, listClientDnsEvidence, listClientInventory } from "../selectors";
import { clientTokens, selectedClientValue } from "./clients";
import type { ConsoleFilters } from "../types";
import { dnsInterestTrafficClass } from "../../traffic-window.mjs";

function normalizeToken(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

export function appDeviceLabel(row: Record<string, any>) {
  if (row.client_attributed === false || row.attribution_state === "needs_attribution") {
    const label = String(row.label || "").trim();
    if (label && label !== "Unknown LAN device") return label;
    return row.client_label || row.client_key || row.device_key || row.ip || "Unknown LAN device";
  }
  return row.device_label || row.label || row.id;
}

// Only the explicit choice survives a fresh device search. Pagination and
// evidence links also pin the currently displayed device when auto-selected.
export function appFilterParams(filters: ConsoleFilters, includeServiceDns: boolean, selectedClientId?: string) {
  const params: Record<string, string> = {};
  for (const key of ["period", "channel", "route", "confidence", "trafficClass", "client"] as const) {
    const value = filters[key];
    if (value && value !== "all" && !(key === "period" && value === "today")) params[key] = value;
  }
  if (selectedClientId) params.client = selectedClientId;
  if (filters.search) params.search = filters.search;
  if (includeServiceDns) params.showServiceDns = "1";
  return params;
}

// Both editions use one identity, time window and set of DNS evidence. Limit
// the visible lists only after selecting the device and filtering its evidence.
export function appEvidence(filters: ConsoleFilters, page: number, pageSize: number, includeServiceDns: boolean) {
  // A device can span multiple routes and channels. Its aggregate label cannot
  // tell us whether individual destinations match an evidence filter.
  const { period, trafficClass, search } = filters;
  const deviceFilters = { period, trafficClass, search };
  const inventory = listClientInventory({ page: 1, pageSize: 25, filters: deviceFilters });
  const appDeviceRows = listAppDeviceRows({ pageSize: 100, filters: deviceFilters, minBytes: 1024 * 1024 });
  const requested = filters.client && filters.client !== "all" ? filters.client : "";
  const selected = requested
    ? listClientInventory({ page: 1, pageSize: 1, filters: { ...deviceFilters, client: requested }, showInactive: true }).rows[0]
    : appDeviceRows[0] ?? inventory.rows[0];
  const selectedClientId = selectedClientValue(selected);
  const apps = selected
    ? listAppFamilyRows({ page, pageSize, filters: { ...filters, client: selectedClientId }, clientTarget: selected })
    : { rows: [], totalBytes: 0, namedBytes: 0, page: 1, totalPages: 1, total: 0, pageSize };
  const tokens = new Set(clientTokens(selected).map(normalizeToken));
  const dnsRows = selected
    ? listClientDnsEvidence(selected, filters.period || "today", { limit: 300 })
      .filter(row => clientTokens(row).some(identity => tokens.has(normalizeToken(identity))))
      .filter(row => Number(row.count ?? row.dns_queries ?? 0) > 0 && row.domain)
      .filter(row => includeServiceDns || dnsInterestTrafficClass(row) !== "service_background")
      .sort((a, b) => Date.parse(b.latest || "") - Date.parse(a.latest || "") || Number(b.count) - Number(a.count))
      .slice(0, 25)
    : [];
  const measured = Number(selected?.total_bytes ?? 0);
  return {
    devices: inventory.rows,
    appDeviceRows,
    selected,
    selectedClientId,
    selectedTitle: selected?.label || selected?.client_label || selected?.id || "selected device",
    apps,
    dnsRows,
    totalBytes: apps.totalBytes,
    namedBytes: apps.namedBytes,
    unassignedBytes: apps.totalBytes - apps.namedBytes,
    filtered: [filters.route, filters.channel, filters.confidence, trafficClass].some(value => value && value !== "all"),
    exceedsMeasured: measured > 0 && apps.totalBytes > measured,
  };
}
