import { bucketStartUtc, toMskKey } from "./time/window.mjs";

// A day-to-date counter resets at Moscow midnight. Retain the selected
// totals independently of the shorter history of raw device observations.
export const DAILY_COUNTER_VOLUME_TABLE = `
  create table if not exists client_counter_daily (
    day_start_utc text not null,
    day_msk_key text not null,
    client_key text not null,
    client_label text not null,
    channel text not null,
    confidence text not null,
    bytes integer not null check (bytes > 0),
    via_vps_bytes integer not null check (via_vps_bytes >= 0),
    direct_bytes integer not null check (direct_bytes >= 0),
    unknown_bytes integer not null check (unknown_bytes >= 0),
    flows integer not null,
    last_seen_utc text not null,
    check (bytes = via_vps_bytes + direct_bytes + unknown_bytes),
    primary key (day_start_utc, client_key, channel)
  ) without rowid;`;

// Called in the same writer transaction as the prepared windows. A client
// can own several source addresses whose individual deltas are disjoint.
export function recordDailyCounterVolumes(db, now, rows) {
  const start = bucketStartUtc(now, "day");
  const day = toMskKey(now, "day");
  const replace = db.transaction(() => {
    db.prepare("delete from client_counter_daily where day_start_utc = ?").run(start);
    const insert = db.prepare(`
      insert into client_counter_daily (
        day_start_utc, day_msk_key, client_key, client_label, channel, confidence,
        bytes, via_vps_bytes, direct_bytes, unknown_bytes, flows, last_seen_utc
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (day_start_utc, client_key, channel) do update set
        bytes = bytes + excluded.bytes,
        via_vps_bytes = via_vps_bytes + excluded.via_vps_bytes,
        direct_bytes = direct_bytes + excluded.direct_bytes,
        unknown_bytes = unknown_bytes + excluded.unknown_bytes,
        flows = flows + excluded.flows,
        last_seen_utc = max(last_seen_utc, excluded.last_seen_utc)`);
    for (const row of rows) {
      insert.run(start, day, row.client_key, row.client_label, row.channel, row.confidence,
        row.bytes, row.via_vps_bytes, row.direct_bytes, row.unknown_bytes, row.flows,
        new Date(row.last_seen).toISOString());
    }
  });
  replace();
}

// Only closed-day volume uses this selection. The underlying pyramid and
// its destination details remain available for independent reconciliation.
function selectedDays(includeCovered) {
  return `(
    select d.day_msk_key, d.day_start_utc, d.client_key, d.client_label, d.channel,
           d.confidence, d.traffic_class, d.bytes, d.via_vps_bytes, d.direct_bytes,
           d.unknown_bytes, d.flows, d.route, d.observed_bytes, d.attributed_bytes,
           d.day_start_utc as last_seen, (c.client_key is not null and d.traffic_class = 'personal_cloud') as covered_by_counter
      from client_traffic_daily d
      left join client_counter_daily c on c.day_start_utc = d.day_start_utc
        and c.client_key = d.client_key and c.channel = d.channel
     where c.client_key is null or d.traffic_class not in (${includeCovered ? "'client'" : "'client','personal_cloud'"})
    union all
    select day_msk_key, day_start_utc, client_key, client_label, channel,
           confidence, 'client', bytes, via_vps_bytes, direct_bytes, unknown_bytes, flows,
           case when via_vps_bytes = bytes then 'VPS' when direct_bytes = bytes then 'Direct'
             when unknown_bytes = bytes then 'Unknown' else 'Mixed' end,
           bytes, 0, last_seen_utc, 0
      from client_counter_daily
  )`;
}

export function dailyVolumeSource(db, trafficClass = "all") {
  if (!["all", "client"].includes(trafficClass) ||
      !db.prepare("select 1 from sqlite_master where type='table' and name='client_counter_daily'").get()) {
    return "client_traffic_daily";
  }
  return selectedDays(false);
}

export function retainedVolumeRows(db, startUtc, endUtc) {
  return db.prepare(`
    select *, bytes as total_bytes, 0 as connections, '' as destination_key,
           last_seen as collected_at, 1 as accounting_bucket,
           'daily' as aggregate_layer, 'volume' as measurement_role
      from ${selectedDays(true)}
     where day_start_utc >= ? and day_start_utc < ?
     order by day_start_utc, client_key, channel, traffic_class, route, confidence
  `).iterate(startUtc, endUtc);
}
