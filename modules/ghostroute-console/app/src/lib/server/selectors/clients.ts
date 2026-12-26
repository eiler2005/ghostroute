import { clientUsage, profileUsage, isProfileCounter } from "../../client-usage.mjs";
import { measuredClientDestinations, preparedProfileActivity } from "../selectors";
import type { ConsoleFilters } from "../types";

export {
  buildClientsModel,
  listAppDeviceRows,
  listAppFamilyRows,
  listClientAppFamilies,
  listClientDomainBreakdown,
  listClientDnsEvidence,
  listClientDnsDomains,
  listClientSiteEvidence,
  listSiteEvidenceRows,
  listClientDestinationsByLane,
  listClientLaneSummary,
  listAlarmEvents,
  listDnsQueryLog,
  listRouteEvidenceDefects,
  listClientActivity,
  listClientInventory,
} from "../selectors";

export function clientTokens(client?: Record<string, any>) {
  return [
    client?.client_key,
    client?.client_label,
    client?.device_key,
    client?.device_label,
    client?.label,
    client?.id,
    client?.ip,
    client?.client_ip,
    client?.profile,
    client?.client,
    ...(client?.aliases || []),
    ...(client?.observed_aliases || []),
    ...(client?.observed_identities || []),
  ].filter(Boolean).map(String);
}

export function selectedClientValue(client?: Record<string, any>) {
  return client?.client_key || client?.id || client?.device_key || client?.label || client?.client_label || client?.device_label || "";
}

export function clientUsageForDevice(
  client: Record<string, any>,
  filters: ConsoleFilters,
  options: { view: string; family: string; query: string; recent: boolean; page: string; fallbackDomains?: boolean },
) {
  const key = client.client_key || client.id || "";
  const saved = preparedProfileActivity(filters.period);
  const profile = saved?.profiles?.find((item: Record<string, any>) => item.client_key === key);
  const { rows, sampledBytes, filtered } = measuredClientDestinations(key, filters);
  const usage = clientUsage(rows, options);
  const total = Number(client.total_bytes);
  return {
    ...usage,
    activity: profile ? profileUsage(profile.groups, { ...options, filters }) : null,
    profileOnly: !sampledBytes && Boolean(profile || isProfileCounter(client)),
    activityFrom: saved?.from,
    activityThrough: saved?.through,
    sampledBytes,
    unnamedBytes: sampledBytes - usage.domainBytes,
    conflict: !filtered && Number.isSafeInteger(total) && total > 0 && sampledBytes > total,
  };
}
