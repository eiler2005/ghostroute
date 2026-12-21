import { dailyVolumeSource } from "./daily-counter-volume.mjs";

function scopeKey(row) {
  return JSON.stringify([row.client_key, row.channel || "Unknown"]);
}

export function observedVolume(db, segments, trafficClass, clientKeys, counterRows) {
  const classes = trafficClass === "all" ? ["client", "personal_cloud"] : [trafficClass];
  const counters = new Set(counterRows.map(scopeKey));
  let bytes = 0;
  for (const segment of segments) {
    const closedDays = segment.layer === "daily";
    const table = closedDays ? dailyVolumeSource(db, trafficClass) : `client_traffic_${segment.layer}`;
    const timeColumn = closedDays ? "day_start_utc" : segment.layer === "hourly" ? "hour_start_utc" : "bucket_start_utc";
    const rows = db.prepare(`
      select client_key, channel, sum(bytes) as bytes
        from ${table}
       where ${timeColumn} >= ? and ${timeColumn} < ?
         and traffic_class in (${classes.map(() => "?").join(", ")})
         and lower(coalesce(confidence, '')) <> 'dns-interest'
       group by client_key, channel
    `).iterate(segment.start, segment.end, ...classes);
    for (const row of rows) {
      if (clientKeys.has(row.client_key) && (closedDays || !counters.has(scopeKey(row)))) {
        bytes += Number(row.bytes || 0);
      }
    }
  }
  for (const row of counterRows) {
    if (clientKeys.has(row.client_key) && String(row.confidence || "").toLowerCase() !== "dns-interest") {
      bytes += Number(row.bytes || 0);
    }
  }
  return bytes;
}
