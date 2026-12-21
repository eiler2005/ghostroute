import { destinationAttributionCoverage, readDashboardSnapshot } from "./dashboard-analytics.mjs";
import assert from 'node:assert/strict';
import { MAX_TRAFFIC_RETENTION_DAYS, trafficRetentionDays, trafficRetentionPolicy } from './traffic-retention.mjs';

export function assertTrafficVolumeContract(db, now = new Date().toISOString()) {
  // Both projections must be read from the same committed SQLite snapshot.
  return db.transaction(() => verifyVolume(db, Date.parse(now)))();
}

function verifyVolume(db, nowMs) {
  assert.ok(Number.isFinite(nowMs), 'invalid volume verification time');
  const sum = (table, where = '') => db.prepare(`select coalesce(sum(bytes),0) bytes from ${table} ${where}`).safeIntegers().get().bytes;
  const detailBytes = sum('client_destination_by_lane');
  const { compact } = trafficRetentionPolicy();
  assert.equal(sum('client_traffic_by_lane', "where traffic_lane != 'all'"), detailBytes, 'classified lanes differ from destination evidence');
  const layers = [
    ['5min', 'client_traffic_5min', 'bucket_start_utc', trafficRetentionDays(process.env.GHOSTROUTE_FINE_AGGREGATE_RETENTION_DAYS, 8)],
    ['hour', 'client_traffic_hourly', 'hour_start_utc', trafficRetentionDays(process.env.GHOSTROUTE_AGGREGATE_RETENTION_DAYS, 35, 31)],
    ['day', 'client_traffic_daily', 'day_start_utc', trafficRetentionDays(process.env.GHOSTROUTE_DAILY_AGGREGATE_RETENTION_DAYS, 90, 35)],
    ['week', 'client_traffic_weekly', 'week_start_utc', MAX_TRAFFIC_RETENTION_DAYS],
    ['month', 'client_traffic_monthly', 'month_start_utc', MAX_TRAFFIC_RETENTION_DAYS],
  ];
  const lanes = db.prepare(`select bucket_start_utc as bucket, sum(bytes) as bytes
    from client_traffic_by_lane where traffic_lane='all' and bucket_granularity=?
    group by bucket_start_utc order by bucket_start_utc`).safeIntegers();
  const excludedLaneBuckets = {};
  let volumeBytes = 0n, excludedBytes = 0n;
  for (const [layer, table, time, days] of layers) {
    const totals = db.prepare(`select ${time} as bucket, sum(bytes) as bytes from ${table}
      group by ${time} order by ${time}`).safeIntegers().all();
    const cutoff = nowMs - days * 86400000;
    const mismatch = `all-lane ${layer} volume differs from total pyramid`;
    let index = 0;
    for (const { bucket, bytes } of lanes.iterate(layer)) {
      // Only a strictly older prefix can have expired on the shorter side.
      // Compare all retained totals, including any older than the cutoff.
      if (!compact && days < MAX_TRAFFIC_RETENTION_DAYS && totals.length && bucket < totals[0].bucket && Date.parse(bucket) < cutoff) {
        excludedLaneBuckets[layer] = (excludedLaneBuckets[layer] || 0) + 1;
        excludedBytes += bytes;
        continue;
      }
      const expected = totals[index++];
      assert.ok(expected && expected.bucket === bucket, `${mismatch} (unpaired UTC bucket)`);
      assert.ok(bytes === expected.bytes, `${mismatch} (unequal bucket bytes)`);
      volumeBytes += bytes;
    }
    assert.ok(index === totals.length, `${mismatch} (missing all-lane bucket)`);
  }
  assert.equal(sum('client_traffic_by_lane', "where traffic_lane='all'"), volumeBytes + excludedBytes, 'all lanes differ from measured volume');
  for (const {payload_json} of db.prepare("select payload_json from traffic_window_snapshots where kind='dashboard'").all()) {
    const saved = JSON.parse(payload_json);
    const model = readDashboardSnapshot(saved), clients = model.devices || [];
    if (model.detailCoverage) {
      const expected = destinationAttributionCoverage(model.detailCoverage);
      assert.ok(expected, 'invalid destination subset of the flow sample');
      if (saved.destinationAttributionCoverage?.denominator === "flow_detail") {
        assert.deepEqual(saved.destinationAttributionCoverage, expected, 'destination coverage differs from flow detail');
      }
    }
    if (!clients.length) continue;
    const total = clients.reduce((n,row)=>n+Number(row.bytes || 0),0);
    assert.equal(model.totals.observedBytes,total,'dashboard total differs from complete client sum');
    assert.equal(model.dashboardAnalytics.channelTraffic.reduce((n,r)=>n+r.bytes,0),total,'channel volumes differ from complete client sum');
    assert.equal(model.totals.observedBytes,model.totals.viaVpsBytes+model.totals.directBytes+model.totals.unknownBytes,'dashboard route partition differs from total');
    if (model.window==='today') {
      assert.equal(model.dashboardAnalytics.trafficToday.totalBytes,total,'dashboard chart differs from client volume');
    }
  }
  return { volumeBytes: Number(volumeBytes), detailBytes: Number(detailBytes), excludedLaneBuckets };
}
