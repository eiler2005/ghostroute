import { isIP } from "node:net";
import { classifyAppFamily, isObservedClientApp } from "./app-family.mjs";
import { isDomainLikeLabel, isInternalGhostRouteRow, isServiceEvidenceRow } from "./attribution-eligibility.mjs";

// A profile counter measures volume. An authenticated proxy event identifies
// one target. Only the latter belongs here, keyed by its original v3 fact ID.
const PROFILE_EVENT = `
  evidence_level = 'proxy_connection_event' and destination_kind = 'connection_event'
  and identity_confidence = 'observed' and byte_confidence = 'not_measured'
  and allocation_basis = 'connection_event_only' and accounting_status = 'ok'
  and bytes = 0 and connections = 1 and client_key != ''
  and channel in ('A/Home Reality','Channel B','Channel C','Channel anyT','Channel Snell','Channel Amn')
  and client_key not like 'unattributed:%' and client_key not like 'remote:%'
  and client_key not like 'unknown%' and client_key != 'lab-probe'`;

// The partial index is owned by the writer. Raw retention also removes its
// entries. A repeated import replaces the same fact rather than counting it twice.
export function prepareProfileActivity(db, start, end) {
  db.exec(`create index if not exists idx_verified_profile_events on traffic_facts(
    event_ts_utc, client_key, channel, route, traffic_class, confidence, destination
  ) where ${PROFILE_EVENT}`);
  const rows = db.prepare(`select client_key, channel, route, traffic_class, confidence,
      lower(destination) as target, count(*) as connections, max(event_ts_utc) as latest
    from traffic_facts where ${PROFILE_EVENT} and event_ts_utc >= ? and event_ts_utc < ?
    group by client_key, channel, route, traffic_class, confidence, lower(destination)`);
  const clients = new Map();
  for (const { client_key, target, ...group } of rows.iterate(start, end)) {
    const host = target.replace(/\.$/, "");
    const ip = isIP(host);
    if (!ip && (!isDomainLikeLabel(host) || !/^[a-z0-9.-]+$/.test(host) ||
        host.length > 253 || host.endsWith(".local") || host.endsWith(".localhost") ||
        isInternalGhostRouteRow({ domain: host }))) continue;
    const domain = ip ? "" : host;
    const app = domain ? classifyAppFamily(domain) : null;
    const family = app && isObservedClientApp(domain, app) && !isServiceEvidenceRow(group)
      ? app.app_family : "";
    const client = clients.get(client_key) || { client_key, groups: [], latest: "", channels: [] };
    if (!client.channels.includes(group.channel)) client.channels.push(group.channel);
    if (group.latest > client.latest) client.latest = group.latest;
    client.groups.push({ ...group, domain, family });
    clients.set(client_key, client);
  }
  return [...clients.values()];
}

// A profile can have authenticated events before its first counter update.
// Never look up a profile by a display name or a shared device alias.
export function withProfileActivity(rows, profiles, trafficClass = "all") {
  if (!profiles.length) return rows;
  const inventory = rows.slice();
  const positions = new Map(rows.map((row, i) => [row.client_key, i]));
  for (const profile of profiles) {
    const key = profile.client_key;
    const groups = profile.groups.filter(group => !trafficClass || trafficClass === "all" || group.traffic_class === trafficClass);
    if (!groups.length) continue;
    const position = positions.get(key) ?? inventory.length;
    const row = inventory[position];
    const latest = groups.reduce((last, group) => group.latest > last ? group.latest : last, row?.last_seen || "");
    const channels = [...new Set(groups.map(group => group.channel))];
    const routes = new Set(groups.map(group => group.route));
    const measured = Number(row?.total_bytes) > 0;
    inventory[position] = {
      id: key, client_key: key, label: key, client_label: key, ...row,
      ...(!measured && {
        total_bytes: null, channel: channels[0], confidence: "observed",
        route: routes.size === 1 ? groups[0].route : "Unknown",
      }),
      channels: [...new Set([...(row?.channels || []), ...channels])],
      last_seen: latest,
      profile_connections: groups.reduce((sum, group) => sum + group.connections, 0),
    };
  }
  return inventory;
}

export function isProfileCounter(client) {
  return [client.channel, ...(client.channels || [])].some(channel =>
    ["A/Home Reality", "Channel B", "Channel C", "Channel D", "Channel anyT", "Channel Snell", "Channel Amn"].includes(channel));
}

export function profileUsage(groups, options = {}) {
  const family = options.family || "";
  const query = String(options.query || "").trim().toLowerCase();
  const apps = new Map();
  const domains = new Map();
  const allDomains = new Set();
  let connections = 0, namedConnections = 0, appConnections = 0;
  function add(map, label, group, alternate) {
    const item = map.get(label) || { label, connections: 0, latest: "", matched: false };
    item.connections += group.connections;
    if (group.latest > item.latest) item.latest = group.latest;
    item.matched ||= !query || label.toLowerCase().includes(query) || alternate.toLowerCase().includes(query);
    map.set(label, item);
  }
  const { channel, route, trafficClass, confidence } = options.filters || {};
  const filters = Object.entries({ channel, route, traffic_class: trafficClass, confidence })
    .filter(([, value]) => value && value !== "all");
  for (const group of groups) {
    if (filters.some(([key, value]) => group[key] !== value)) continue;
    connections += group.connections;
    if (!group.domain) continue;
    namedConnections += group.connections;
    allDomains.add(group.domain);
    if (!family || group.family === family) add(domains, group.domain, group, group.family);
    if (!group.family) continue;
    appConnections += group.connections;
    add(apps, group.family, group, group.domain);
  }
  const showDomains = Boolean(family || options.view === "domains" ||
    (options.view !== "apps" && !apps.size && domains.size));
  const results = [...(showDomains ? domains : apps).values()]
    .filter(row => row.matched)
    .map(({ matched, ...row }) => row)
    .sort((a, b) => (options.recent && b.latest.localeCompare(a.latest)) ||
      b.connections - a.connections || a.label.localeCompare(b.label));
  const pages = Math.max(1, Math.ceil(results.length / 8));
  const page = Math.min(pages, Math.max(1, Number.parseInt(options.page, 10) || 1));
  return {
    connections, namedConnections, appConnections, appCount: apps.size, domainCount: allDomains.size,
    showDomains, page, pages, total: results.length, rows: results.slice(8 * (page - 1), 8 * page),
  };
}
