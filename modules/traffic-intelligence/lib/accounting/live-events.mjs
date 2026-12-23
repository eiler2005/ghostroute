import { trafficClassFor } from "./traffic-classification.mjs";

// The existing VPS writer installs both indexes. Keep the time range first
// and include the common filters, so counting never needs the evidence JSON.
export const LIVE_CLASS_INDEXES = `
  create index if not exists idx_events_live_class on events(
    occurred_at desc, client, client_ip, channel, destination, dns_qname,
    summary, destination_ip, source_log, route, confidence
  );
  create index if not exists idx_route_decisions_live_class on route_decisions(
    occurred_at desc, client, client_ip, channel, destination, dns_qname,
    destination_ip, source_log, route, confidence
  );
`;

export function liveClassificationFields(row) {
  return {
    source_kind: row.kind,
    client: row.client,
    client_ip: row.client_ip,
    channel: row.channel,
    destination: row.destination || row.dns_qname || row.summary || row.destination_ip,
    source_log: row.source_log || "",
  };
}

function liveDestinationSql(table) {
  const summary = table === "events" ? "nullif(summary, '')," : "";
  return `coalesce(nullif(destination, ''), nullif(dns_qname, ''), ${summary} destination_ip)`;
}

// whereSql is the caller's compiled predicate. All filter values are bound.
// Group each source separately to keep the ordered page projection out of
// the count. SQL still works while upgrading an older database without indexes.
export function liveClassCount(db, whereSql, params, trafficClass) {
  let total = 0;
  for (const [table, kind] of [["events", "event"], ["route_decisions", "route_decision"]]) {
    const groups = db.prepare(`
      select client, client_ip, channel,
        ${liveDestinationSql(table)} as resolved_destination,
        source_log, count(*) as n
      from ${table} ${whereSql}
      group by client, client_ip, channel, resolved_destination, source_log`);
    for (const row of groups.iterate(...params)) {
      const fields = liveClassificationFields({ ...row, kind, destination: row.resolved_destination });
      if (trafficClassFor(fields) === trafficClass) total += Number(row.n);
    }
  }
  return total;
}

export function liveClassPageIds(db, whereSql, params, trafficClass, offset, pageSize) {
  const { eventIds, decisionIds } = selectPage(db, whereSql, params, trafficClass, offset, pageSize, false);
  return { eventIds, decisionIds };
}

// The first paint needs a page and a link to the exact list. Only advertise
// a next page after seeing its first match. A sparse prefix proves no total.
export function liveServicePreviewIds(db, whereSql, params, pageSize) {
  return selectPage(db, whereSql, params, "service_background", 0, pageSize, true);
}

function selectPage(db, whereSql, params, trafficClass, offset, pageSize, preview) {
  // A sparse class can skip many candidates. Repeated classification inputs
  // share a bounded memo, and consumers fetch display columns by ID afterward.
  const candidates = db.prepare(`
    select kind, page_id, client, client_ip, channel, destination, source_log
      from (
        select 'event' as kind, id, occurred_at, cast(id as text) as page_id,
               client, client_ip, channel, ${liveDestinationSql("events")} as destination, source_log
          from events ${whereSql}
        union all
        select 'route_decision' as kind, id, occurred_at, cast(id as text) as page_id,
               client, client_ip, channel, ${liveDestinationSql("route_decisions")} as destination, source_log
          from route_decisions ${whereSql}
        order by occurred_at desc, id desc, kind asc
      )`);
  const eventIds = [];
  const decisionIds = [];
  const classified = new Map();
  let seen = 0, scanned = 0;
  for (const raw of candidates.iterate(...params, ...params)) {
    if (preview && scanned++ === 4096) return { eventIds, decisionIds, hasMore: false, total: null };
    const fields = liveClassificationFields(raw);
    const key = JSON.stringify(fields);
    let hit = classified.get(key);
    if (hit === undefined) {
      hit = trafficClassFor(fields) === trafficClass;
      if (classified.size < 4096 && key.length <= 1024) classified.set(key, hit);
    }
    if (!hit || seen++ < offset) continue;
    if (preview && seen > pageSize) return { eventIds, decisionIds, hasMore: true, total: null };
    (raw.kind === "event" ? eventIds : decisionIds).push(raw.page_id);
    if (!preview && seen === offset + pageSize) break;
  }
  return { eventIds, decisionIds, hasMore: false, total: preview ? seen : null };
}
