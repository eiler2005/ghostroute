import { mskWindowBounds } from "../../src/lib/time/window.mjs";

// A full collector can finish before the router's last poll of the day.
// Only revisit the last successful import, with one poll of overlap.
export function previousDayTail(db, now, origin = null) {
  const end = mskWindowBounds("today", now).startUtc;
  const start = new Date(Date.parse(end) - 86400000).toISOString();
  if (origin != null && origin >= Date.parse(end)) return null;
  if (db.prepare("select 1 from snapshots where type='traffic_facts_close' and source=?").get(end)) return null;
  const last = db.prepare(`select max(collected_at) from snapshots where type='traffic_facts'
    and collected_at >= ? and collected_at < ?`).pluck().get(start, end);
  if (!last) return null;
  const from = new Date(Math.max(Date.parse(start), origin ?? 0, Date.parse(last) - 300000)).toISOString();
  return { from, end };
}

export function closingPayload(db, tail, payload) {
  if (payload.schema_version !== 3 || payload.source?.source_report !== "traffic-evidence" ||
      !Array.isArray(payload.traffic_facts) || !payload.traffic_facts.length ||
      Date.parse(payload.window?.end_ts_utc) !== Date.parse(tail.end) ||
      !(Date.parse(payload.window?.start_ts_utc) <= Date.parse(tail.from)) ||
      payload.collector_metrics?.warnings?.some(row => row.code === "state_dir_unavailable")) {
    throw new Error("Missing or incomplete previous-day evidence");
  }
  const known = db.prepare("select 1 from traffic_facts where fact_id=?");
  const inRange = value => Date.parse(value) >= Date.parse(tail.from) && Date.parse(value) < Date.parse(tail.end);
  const facts = payload.traffic_facts.filter(row => row.fact_id && inRange(row.event_ts_utc) && !known.get(row.fact_id));
  const links = new Set(facts.map(row => row.dns_link_id).filter(Boolean));
  const observations = (payload.coverage?.channel_observations || []).filter(row => inRange(row.ts));
  return { traffic_facts: facts, dns_links: (payload.dns_links || []).filter(row => links.has(row.id || row.dns_link_id)),
    coverage: { channel_observations: observations }, source: { command: tail.end } };
}
