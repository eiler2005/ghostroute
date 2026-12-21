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

// whereSql is the caller's compiled predicate. All filter values are bound.
// Group each source separately to keep the ordered page projection out of
// the count. SQL still works while upgrading an older database without indexes.
export function liveClassCount(db, whereSql, params, trafficClass) {
  let total = 0;
  for (const [table, kind] of [["events", "event"], ["route_decisions", "route_decision"]]) {
    const summary = table === "events" ? "nullif(summary, '')," : "";
    const groups = db.prepare(`
      select client, client_ip, channel,
        coalesce(nullif(destination, ''), nullif(dns_qname, ''), ${summary} destination_ip) as resolved_destination,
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
