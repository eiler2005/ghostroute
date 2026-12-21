import { bucketStartUtc, mskWindowBounds } from "./time/window.mjs";

// Each summary already covers the day to date. Keep the latest observation
// per scope, even after the much larger raw snapshots expire.
export const NETWORK_BOUNDARY_TABLE = `
  create table if not exists network_boundary_daily (
    day_start_utc text not null,
    scope text not null check (scope in ('internet','local')),
    start_utc text not null,
    end_utc text not null,
    status text not null,
    total_bytes integer not null,
    rx_bytes integer,
    tx_bytes integer,
    primary key (day_start_utc, scope)
  );`;

const DAY = 86400000;
const bytes = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => typeof value === "string" && /(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? Date.parse(value) : NaN;

export function recordNetworkBoundary(db, collectedAt, payload) {
  if (payload?.source?.command !== "traffic-summary" || payload.source.period !== "today" ||
      !payload.network_boundary || !Number.isFinite(timestamp(collectedAt))) return;
  for (const scope of ["internet", "local"]) {
    const row = payload.network_boundary[scope];
    if (!["observed", "partial"].includes(row?.status) || !bytes(row.total_bytes)) continue;
    const from = timestamp(row.from), to = timestamp(row.to);
    if (!(from < to && to <= timestamp(collectedAt) + 60000)) continue;
    const day = bucketStartUtc(row.from, "day");
    if (to > Date.parse(day) + DAY || (payload.window?.from && !(from >= timestamp(payload.window.from)))) continue;
    const wan = scope === "internet";
    if (wan && !(bytes(row.rx_bytes) && bytes(row.tx_bytes) && row.rx_bytes + row.tx_bytes === row.total_bytes)) continue;
    db.prepare(`insert into network_boundary_daily
      (day_start_utc,scope,start_utc,end_utc,status,total_bytes,rx_bytes,tx_bytes)
      values (?,?,?,?,?,?,?,?)
      on conflict(day_start_utc,scope) do update set
        start_utc=excluded.start_utc, end_utc=excluded.end_utc, status=excluded.status,
        total_bytes=excluded.total_bytes, rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes
      where excluded.end_utc >= network_boundary_daily.end_utc`)
      .run(day, scope, new Date(from).toISOString(), new Date(to).toISOString(), row.status,
        row.total_bytes, wan ? row.rx_bytes : null, wan ? row.tx_bytes : null);
  }
}

export function networkBoundary(db, period = "today", now = new Date()) {
  const { startUtc, window } = mskWindowBounds(period, now);
  const today = bucketStartUtc(now, "day");
  const days = 1 + (Date.parse(today) - Date.parse(startUtc)) / DAY;
  const rows = db.prepare(`select * from network_boundary_daily
    where day_start_utc between ? and ? order by day_start_utc`).all(startUtc, today);
  function summary(scope) {
    const samples = rows.filter(row => row.scope === scope);
    const sum = name => samples.length ? samples.reduce((total, row) => total + row[name], 0) : null;
    const partial = samples.length < days || samples.some(row => {
      const start = Date.parse(row.day_start_utc);
      const end = row.day_start_utc === today ? now.getTime() : start + DAY;
      return row.status !== "observed" || Date.parse(row.start_utc) - start > 120000 ||
        end - Date.parse(row.end_utc) > (row.day_start_utc === today ? 900000 : 120000);
    });
    return {
      status: !samples.length ? "unavailable" : partial ? "partial" : "observed",
      total_bytes: sum("total_bytes"),
      rx_bytes: scope === "internet" ? sum("rx_bytes") : null,
      tx_bytes: scope === "internet" ? sum("tx_bytes") : null,
      from: samples[0]?.start_utc ?? null, to: samples.at(-1)?.end_utc ?? null,
    };
  }
  return { period: window, days, internet: summary("internet"), local: summary("local") };
}

// Remote ingress without a proven profile is a separate observation. Only
// expose it alongside the WAN reading published by the very same summary.
export function networkOverview(db, period = "today", now = new Date()) {
  const boundary = networkBoundary(db, period, now);
  const result = { ...boundary, unprofiledIngressBytes: null };
  if (boundary.period !== "today" || !boundary.internet.to) return result;
  const row = db.prepare(`select payload_json from snapshots where rowid = (
    select rowid from snapshots where type = 'traffic_summary' and julianday(collected_at) is not null
    order by julianday(collected_at) desc, rowid desc limit 1
  )`).get();
  if (!row?.payload_json) return result;
  let summary;
  try { summary = JSON.parse(row.payload_json); } catch { return result; }
  const wan = summary?.network_boundary?.internet;
  const ingress = summary?.totals?.unprofiled_home_reality_bytes;
  if (summary?.source?.command === "traffic-summary" && summary.source.period === "today" &&
      timestamp(wan?.from) === Date.parse(boundary.internet.from) &&
      timestamp(wan?.to) === Date.parse(boundary.internet.to) &&
      wan.total_bytes === boundary.internet.total_bytes &&
      wan.rx_bytes === boundary.internet.rx_bytes && wan.tx_bytes === boundary.internet.tx_bytes &&
      ["observed", "partial"].includes(wan.status) && bytes(ingress)) {
    result.unprofiledIngressBytes = ingress;
  }
  return result;
}
