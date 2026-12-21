export function isUsefulClientSql(column = "client") {
  return `trim(${column}) != '' and lower(trim(${column})) not in ('unknown','client','not observed') and lower(trim(${column})) not glob '[0-9]*ms'`;
}

export function notSystemDestinationSql(destination = "destination", dns = "dns_qname") {
  return `coalesce(${destination}, destination_ip, ${dns}, '') != ''
    and ${destination} not like '192.168.%'
    and ${destination} not like '10.%'
    and ${destination} not like '172.16.%'
    and ${destination} not like '172.17.%'
    and ${destination} not like '172.18.%'
    and ${destination} not like '172.19.%'
    and ${destination} not like '172.2_.%'
    and ${destination} not like '172.30.%'
    and ${destination} not like '172.31.%'
    and ${destination} not like '127.%'
    and ${destination} not like '169.254.%'
    and ${destination} not like '0.%'
    and lower(${destination}) not like '%localhost%'
    and lower(${destination}) not like '%router.local%'
    and lower(${destination}) not like '%sslip.io%'`;
}

export function notSyntheticAccountingBucketSql(evidenceColumn = "evidence_json") {
  return `coalesce(${evidenceColumn}, '') not like '%"accounting_bucket":true%'
    and coalesce(${evidenceColumn}, '') not like '%"device_counter":true%'`;
}

export function flowTimeSql(column) {
  // SQLite accepts ISO offsets with a colon. Legacy imports also use +0300.
  // A relative clock value cannot identify a recorded instant or be indexed.
  return `julianday(case when lower(${column}) = 'now' then null
    when substr(${column}, -5) glob '[+-][0-9][0-9][0-9][0-9]'
    then substr(${column}, 1, length(${column}) - 2) || ':' || substr(${column}, -2)
    else ${column} end)`;
}

export const FLOW_SEEN_JD = flowTimeSql("coalesce(nullif(event_ts_utc,''), nullif(display_ts_utc,''), nullif(last_seen,''), collected_at)");
export const VISIBLE_FLOW_FILTERS = [
  isUsefulClientSql(),
  "(bytes > 0 or connections > 1 or (connections > 0 and json_valid(evidence_json) and json_extract(evidence_json, '$.evidence_level') = 'proxy_connection_event'))",
  notSystemDestinationSql("destination", "destination"),
  notSyntheticAccountingBucketSql("evidence_json"),
];

// Day views select the newest prepared snapshots before applying this
// range. The predicate must be identical for the writer and the reader.
// Query correctness does not depend on the index having been built yet.
export const VISIBLE_FLOW_INDEX = `
  create index if not exists idx_flow_sessions_visible_day on flow_sessions(
    snapshot_id, ${FLOW_SEEN_JD}, bytes desc,
    coalesce(nullif(last_seen, ''), collected_at) desc, id desc,
    destination, sni, dns_qname
  ) where ${VISIBLE_FLOW_FILTERS.map(item => `(${item})`).join(" and ")};
`;
