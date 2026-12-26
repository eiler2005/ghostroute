import { toMskKey } from './time/window.mjs';

export const MAX_TRAFFIC_RETENTION_DAYS = 90;
export const TRAFFIC_SNAPSHOT_TYPES = ['traffic', 'traffic_summary', 'traffic_facts', 'traffic_evidence', 'router_rollups', 'dns', 'live'];
const DAY_MS = 86400000;
// Canonical UTC values sort directly. Keep legacy and offset timestamps
// together for the original per-row fallback rules in expiry and aggregation.
export const DNS_RANGE_TIME = "case when event_ts_utc glob '????-??-??T??:??:??.???Z' then event_ts_utc else '' end";

export function trafficRetentionDays(value, fallback, minimum = 1) {
  const parsed = Number(value ?? fallback);
  const days = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(MAX_TRAFFIC_RETENTION_DAYS, Math.max(minimum, days));
}

// This profile is opt-in. Older installations retain their independent limits.
export function trafficRetentionPolicy() {
  const days = Number(process.env.GHOSTROUTE_TRAFFIC_RETENTION_DAYS);
  const compact = Number.isInteger(days) && days > 0 && days < MAX_TRAFFIC_RETENTION_DAYS;
  const maxDays = compact ? days : MAX_TRAFFIC_RETENTION_DAYS;
  const rawDays = trafficRetentionDays(process.env.GHOSTROUTE_RAW_RETENTION_DAYS, 7);
  const fineDays = trafficRetentionDays(process.env.GHOSTROUTE_FINE_AGGREGATE_RETENTION_DAYS, 8);
  return {
    compact, maxDays,
    rawDays: compact ? Math.min(rawDays, maxDays, 2) : rawDays,
    fineDays: compact ? Math.min(fineDays, maxDays, 3) : fineDays,
    dailyDays: Math.max(31, maxDays),
  };
}

export function configureTrafficStorage(db) {
  const { compact } = trafficRetentionPolicy();
  // WAL initialization itself writes the first page. Only a brand-new file
  // can opt into incremental reclamation without a blocking database rewrite.
  if (compact && !db.pragma('page_count', { simple: true })) db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 10000');
  if (compact) db.pragma('journal_size_limit = 67108864');
}

// Called only by the full writer, after pruning and outside any transaction.
export function maintainTrafficStorage(db, now = new Date().toISOString()) {
  if (!trafficRetentionPolicy().compact) return null;
  if (!Number.isFinite(Date.parse(now))) throw new Error('Invalid traffic maintenance time');
  const slot = toMskKey(now, '5min');
  const clock = slot.slice(11);
  if (clock < '04:15' || clock >= '05:30') return null;
  db.exec('create table if not exists traffic_maintenance (id integer primary key check(id=1), completed_at text not null)');
  const last = db.prepare('select completed_at from traffic_maintenance where id=1').pluck().get();
  if (last && toMskKey(last) >= slot.slice(0, 10)) return null;
  const incremental = db.pragma('auto_vacuum', { simple: true }) === 2;
  const timeout = db.pragma('busy_timeout', { simple: true });
  try {
    // A long reader must not delay the short collectors waiting on this writer.
    db.pragma('busy_timeout = 100');
    const [{ busy }] = db.pragma('wal_checkpoint(TRUNCATE)');
    // A pinned reader must not spend the page budget on every retry.
    if (!busy) db.transaction(() => {
      if (incremental) db.pragma('incremental_vacuum(4096)');
      db.prepare('insert or replace into traffic_maintenance values(1, ?)').run(now);
    })();
    return { busy: Boolean(busy), incremental, freePages: db.pragma('freelist_count', { simple: true }) };
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

// Fixed schema-owned names only. Operator settings, audit and client credentials
// are outside this list. Bucket start time bounds coarse history conservatively.
const historyColumns = {
  normalized_devices: 'collected_at',
  normalized_flows: 'collected_at',
  normalized_dns: 'collected_at',
  traffic_facts: "coalesce(nullif(event_ts_utc, ''), collected_at)",
  traffic_clients: 'collected_at',
  traffic_dns_links: 'collected_at',
  traffic_attribution_gaps: 'collected_at',
  router_traffic_rollups: "coalesce(nullif(window_start_utc, ''), collected_at)",
  hourly_traffic: 'hour_key',
  events: 'occurred_at',
  route_decisions: 'occurred_at',
  flow_sessions: "coalesce(nullif(last_seen, ''), collected_at)",
  dns_query_log: "coalesce(nullif(event_ts_utc, ''), collected_at)",
  device_inventory: 'last_seen',
  destination_enrichment: 'last_seen',
  filter_decisions: 'observed_at_utc',
};
const aggregateColumns = {
  network_boundary_daily: 'day_start_utc',
  client_counter_daily: 'day_start_utc',
  client_traffic_by_lane: 'bucket_start_utc',
  client_destination_by_lane: 'bucket_start_utc',
  client_route_evidence_defects: 'bucket_start_utc',
  traffic_window_snapshots: 'window_end_utc',
  top_clients_window: 'computed_at_utc',
  top_destinations_window: 'computed_at_utc',
};
for (const prefix of ['client_traffic', 'client_destination_traffic', 'dns_log']) {
  for (const [layer, column] of Object.entries({
    '5min': 'bucket_start_utc', hourly: 'hour_start_utc', daily: 'day_start_utc',
    weekly: 'week_start_utc', monthly: 'month_start_utc',
  })) aggregateColumns[`${prefix}_${layer}`] = column;
}

export function pruneTrafficHistory(db, now, { aggregatesOnly = false } = {}) {
  const timestamp = Date.parse(now);
  if (!Number.isFinite(timestamp)) throw new Error('Invalid traffic retention time');
  const { compact, maxDays, dailyDays, rawDays, fineDays } = trafficRetentionPolicy();
  const before = days => new Date(timestamp - days * DAY_MS).toISOString();
  const cutoff = before(maxDays);
  const deleted = {};
  if (!aggregatesOnly) {
    for (const [table, column] of Object.entries(historyColumns)) {
      const raw = compact && !['hourly_traffic', 'device_inventory', 'destination_enrichment', 'filter_decisions'].includes(table);
      // Today's report can replay an older observation after a collector gap.
      const time = compact && ['normalized_flows', 'normalized_dns'].includes(table)
        ? "coalesce(nullif(event_ts_utc, ''), collected_at)" : column;
      const limit = raw ? before(rawDays) : cutoff;
      if (compact && table === 'normalized_dns') {
        deleted[table] = db.prepare(`delete from normalized_dns where ${DNS_RANGE_TIME} < ? and ${time} < ?`).run(limit, limit).changes;
      } else {
        deleted[table] = db.prepare(`delete from ${table} where ${time} < ?`).run(limit).changes;
      }
    }
    deleted.decision_candidates = db.prepare("delete from decision_candidates where applied=0 and status='pending' and updated_at_utc < ?").run(cutoff).changes;
    const trafficTypes = TRAFFIC_SNAPSHOT_TYPES.map(() => '?').join(',');
    deleted.snapshots = db.prepare(`delete from snapshots where type in (${trafficTypes}) and collected_at < ?`)
      .run(...TRAFFIC_SNAPSHOT_TYPES, compact ? before(rawDays) : cutoff).changes;
    if (compact) {
      deleted.normalized_alerts = db.prepare(`delete from normalized_alerts where snapshot_type in (${trafficTypes}) and collected_at < ?`)
        .run(...TRAFFIC_SNAPSHOT_TYPES, before(rawDays)).changes;
      deleted.ip_enrichment_cache = db.prepare("delete from ip_enrichment_cache where coalesce(nullif(last_seen_utc,''),updated_at_utc) < ?").run(cutoff).changes;
      deleted.aggregate_state = db.prepare(`delete from aggregate_state
        where status='ok' and window_key != 'all' and built_until_utc < ?
        and (model glob 'client_traffic_*' or model glob 'client_destination_*' or model glob 'dns_log_*')`).run(cutoff).changes;
    }
  }
  // Expire totals, their all-lane projection and classified detail atomically.
  db.transaction(() => {
    for (const [table, column] of Object.entries(aggregateColumns)) {
      if (table === 'client_counter_daily' && !db.prepare(
        "select 1 from sqlite_schema where type='table' and name=?",
      ).get(table)) continue;
      if (compact && (table.endsWith('_by_lane') || table === 'client_route_evidence_defects')) {
        const keepBudget = table === 'client_traffic_by_lane'
          ? " and not (bucket_granularity='day' and traffic_lane='all' and bucket_start_utc>=?)" : '';
        // fineDays is capped by maxDays. Bound both branches by one UTC
        // range so the planner can skip the entire active fine layer.
        deleted[table] = db.prepare(`delete from ${table} where bucket_start_utc < ?
          and (bucket_granularity='5min' or (bucket_start_utc < ? ${keepBudget}))`)
          .run(before(fineDays), cutoff, ...(keepBudget ? [before(dailyDays)] : [])).changes;
        continue;
      }
      let limit = cutoff;
      if (compact && table.endsWith('_5min')) limit = before(table === 'dns_log_5min' ? 1 : fineDays);
      if (compact && ['client_traffic_daily', 'network_boundary_daily', 'client_counter_daily'].includes(table)) limit = before(dailyDays);
      deleted[table] = db.prepare(`delete from ${table} where ${column} < ?`).run(limit).changes;
    }
    if (compact) {
      db.prepare(`update client_traffic_by_lane set destinations_count=0, top_destinations_json='[]'
        where bucket_granularity='day' and traffic_lane='all' and bucket_start_utc < ?
        and (destinations_count != 0 or top_destinations_json != '[]')`).run(cutoff);
    }
  })();
  return { max_days: maxDays, cutoff, deleted };
}
