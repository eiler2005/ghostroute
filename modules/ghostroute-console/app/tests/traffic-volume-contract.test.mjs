import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { ensureConsoleSchema, pruneOperationalTables, rebuildPreparedWindows } from '../scripts/lib/normalize.mjs';
import { assertTrafficVolumeContract } from '../scripts/lib/traffic-volume-contract.mjs';

const now = '2026-11-20T12:00:00.000Z';
const daysAgo = (days, minutes = 0) => new Date(Date.parse(now) - days * 86400000 + minutes * 60000).toISOString();

function fixture(t, file = ':memory:') {
  const db = new Database(file);
  t.after(() => db.close());
  ensureConsoleSchema(db);
  for (const [name, days] of [['FINE_AGGREGATE', 8], ['AGGREGATE', 35], ['DAILY_AGGREGATE', 90]]) {
    const key = 'GHOSTROUTE_' + name + '_RETENTION_DAYS';
    const previous = process.env[key];
    process.env[key] = String(days);
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const insertLane = db.prepare(`insert into client_traffic_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,traffic_lane,bytes,unknown_bytes,updated_at_utc)
    values(?,?,?,'all',?,?,?)`);
  const lane = (layer, at, bytes) => insertLane.run(layer, at, at, bytes, bytes, now);
  const pair = (layer, at, bytes) => {
    const name = layer === '5min' ? 'bucket' : layer;
    const suffix = { '5min': '5min', hour: 'hourly', day: 'daily', week: 'weekly', month: 'monthly' }[layer];
    db.prepare(`insert into client_traffic_${suffix}
      (${name}_msk_key,${name}_start_utc,bytes,unknown_bytes,updated_at_utc)
      values(?,?,?,?,?)`).run(at, at, bytes, bytes, now);
    lane(layer, at, bytes);
  };
  return { db, lane, pair, verify: () => assertTrafficVolumeContract(db, now) };
}

test('real retention only exempts an older all-lane prefix and keeps the inclusive cutoff', t => {
  const { db, pair, verify } = fixture(t);
  for (const [layer, days, step] of [['5min', 8, 5], ['hour', 35, 60]]) {
    pair(layer, daysAgo(days, -step), 70);
    pair(layer, daysAgo(days), 20);
    pair(layer, daysAgo(days, step), 10);
  }
  pruneOperationalTables(db, now);
  const changes = db.prepare('select total_changes()').pluck();
  const before = changes.get();
  assert.deepEqual(verify(), { volumeBytes: 60, detailBytes: 0, excludedLaneBuckets: { '5min': 1, hour: 1 } });
  assert.equal(changes.get(), before);
  db.prepare('delete from client_traffic_5min where bucket_start_utc=?').run(daysAgo(8));
  assert.throws(verify, /5min volume differs/);
});

test('the configured retention and the first retained total both bound the exemption', t => {
  const { db, lane, pair, verify } = fixture(t);
  process.env.GHOSTROUTE_FINE_AGGREGATE_RETENTION_DAYS = '12';
  lane('5min', daysAgo(10), 1);
  pair('5min', daysAgo(1), 2);
  assert.throws(verify, /5min volume differs/);
  process.env.GHOSTROUTE_FINE_AGGREGATE_RETENTION_DAYS = '8';
  assert.equal(verify().excludedLaneBuckets['5min'], 1);
  pair('5min', daysAgo(11), 3);
  assert.throws(verify, /5min volume differs/);
  db.prepare('delete from client_traffic_by_lane where bucket_start_utc=?').run(daysAgo(10));
  db.prepare('delete from client_traffic_by_lane where bucket_start_utc=?').run(daysAgo(11));
  assert.throws(verify, /5min volume differs/);
});

test('missing buckets on either side fail even with zero bytes and matching whole-table sums', t => {
  const { db, lane, pair, verify } = fixture(t);
  lane('5min', daysAgo(1), 0);
  assert.throws(verify, /5min volume differs/);
  pair('5min', daysAgo(1, -5), 10);
  assert.throws(verify, /5min volume differs/);
  pair('5min', daysAgo(1, 5), 30);
  assert.throws(verify, /5min volume differs/);
  db.prepare('update client_traffic_by_lane set bucket_start_utc=? where bucket_start_utc=?').run(daysAgo(1, 10), daysAgo(1));
  assert.throws(verify, /5min volume differs/);
  db.prepare('delete from client_traffic_by_lane where bytes=0').run();
  db.prepare('update client_traffic_by_lane set bytes=20').run();
  assert.throws(verify, /5min volume differs/);
  db.prepare('delete from client_traffic_by_lane').run();
  assert.throws(verify, /5min volume differs/);
});

test('a missing interior lane bucket and a one-byte error above the JS integer limit both fail', t => {
  const { db, lane, pair, verify } = fixture(t);
  pair('5min', daysAgo(1, -5), 9007199254740992n);
  pair('5min', daysAgo(1), 0);
  pair('5min', daysAgo(1, 5), 1);
  db.prepare('delete from client_traffic_by_lane where bucket_start_utc=?').run(daysAgo(1));
  assert.throws(verify, /5min volume differs/);
  lane('5min', daysAgo(1), 0);
  verify();
  db.prepare('update client_traffic_by_lane set bytes=bytes+1 where bucket_start_utc=?').run(daysAgo(1, -5));
  assert.throws(verify, /5min volume differs/);
});

test('coarse layers and classified destination evidence stay strict', t => {
  const { db, lane, pair, verify } = fixture(t);
  for (const layer of ['day', 'week', 'month']) {
    pair(layer, daysAgo(1), 10);
    lane(layer, daysAgo(91), 5);
    assert.throws(verify, new RegExp(layer + ' volume differs'));
    db.prepare('delete from client_traffic_by_lane where bucket_start_utc=?').run(daysAgo(91));
  }
  lane('5min', daysAgo(9), 5);
  db.prepare("update client_traffic_by_lane set traffic_lane='other' where bucket_granularity='5min'").run();
  assert.throws(verify, /classified lanes differ/);
});

test('coincident Monday windows reject a source switch despite internally consistent totals', t => {
  const { db } = fixture(t);
  const generatedAt = '2026-11-23T12:00:00.000Z';
  const windowStartUtc = '2026-11-22T21:00:00.000Z';
  const today = {
    window: 'today', trafficClass: 'all', generatedAt, windowStartUtc, windowEndUtc: generatedAt,
    totals: { observedBytes: 120, viaVpsBytes: 30, directBytes: 80, unknownBytes: 10 },
    devices: [
      { client_key: 'fixture-a', bytes: 100, via_vps_bytes: 20, direct_bytes: 80, unknown_bytes: 0 },
      { client_key: 'fixture-b', bytes: 20, via_vps_bytes: 10, direct_bytes: 0, unknown_bytes: 10 },
    ],
    dashboardAnalytics: {
      channelTraffic: [{ channel: 'LAN', bytes: 100 }, { channel: 'Remote', bytes: 20 }],
      channelClients: [
        { channel: 'LAN', client: 'fixture-a', bytes: 80 },
        { channel: 'Remote', client: 'fixture-a', bytes: 20 },
        { channel: 'LAN', client: 'fixture-b', bytes: 20 },
      ],
      trafficToday: { totalBytes: 120 },
    },
  };
  const save = db.prepare(`insert or replace into traffic_window_snapshots(
    kind,window,traffic_class,window_start_utc,window_end_utc,source_version,computed_at_utc,payload_json)
    values('dashboard',?,'all',?,?,'fixture',?,?)`);
  const store = (window, payload) => save.run(window, payload.windowStartUtc || windowStartUtc,
    payload.windowEndUtc, payload.generatedAt, JSON.stringify(payload));
  const verify = () => assertTrafficVolumeContract(db, generatedAt);
  store('today', today);
  const week = { ...today, window: 'week', devices: [...today.devices].reverse() };
  store('week', week);
  assert.doesNotThrow(verify);

  const factTotals = structuredClone(week);
  factTotals.devices[1].bytes = 50;
  factTotals.devices[1].direct_bytes = 30;
  factTotals.totals.observedBytes = 70;
  factTotals.totals.directBytes = 30;
  factTotals.dashboardAnalytics.channelTraffic[0].bytes = 50;
  store('week', factTotals);
  assert.throws(verify, /coincident dashboard windows/);

  const changedRoute = structuredClone(week);
  ++changedRoute.devices[1].via_vps_bytes;
  --changedRoute.devices[1].direct_bytes;
  ++changedRoute.totals.viaVpsBytes;
  --changedRoute.totals.directBytes;
  store('week', changedRoute);
  assert.throws(verify, /coincident dashboard windows/);

  const changedChannel = structuredClone(week);
  ++changedChannel.dashboardAnalytics.channelTraffic[0].bytes;
  --changedChannel.dashboardAnalytics.channelTraffic[1].bytes;
  store('week', changedChannel);
  assert.throws(verify, /coincident dashboard windows/);

  const changedChannelClients = structuredClone(week);
  changedChannelClients.dashboardAnalytics.channelClients = [
    { channel: 'LAN', client: 'fixture-a', bytes: 90 },
    { channel: 'Remote', client: 'fixture-a', bytes: 10 },
    { channel: 'LAN', client: 'fixture-b', bytes: 10 },
    { channel: 'Remote', client: 'fixture-b', bytes: 10 },
  ];
  store('week', changedChannelClients);
  assert.throws(verify, /client volume by channel/);

  store('week', { ...factTotals, generatedAt: '2026-11-23T12:00:01.000Z' });
  assert.doesNotThrow(verify);
  store('week', { ...factTotals, windowStartUtc: undefined });
  assert.doesNotThrow(verify);
  store('week', factTotals);
  store('today', { ...today, devices: [],
    totals: { observedBytes: 999, viaVpsBytes: 0, directBytes: 999, unknownBytes: 0 } });
  assert.doesNotThrow(verify);
});

test('both read-only verification commands report older buckets and reject a current mismatch', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-verification-'));
  const previous = process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
    else process.env.GHOSTROUTE_CONSOLE_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { db, lane, pair } = fixture(t, path.join(dir, 'ghostroute.db'));
  const current = new Date().toISOString();
  db.prepare('insert into collector_runs(started_at,finished_at,ok_count,error_count) values(?,?,4,0)').run(current, current);
  for (const type of ['traffic_summary', 'router_rollups', 'traffic_evidence', 'traffic_facts']) {
    db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'fixture','','{}')").run(type, current);
  }
  rebuildPreparedWindows(db, current);
  lane('5min', new Date(Date.now() - 9 * 86400000).toISOString(), 5);
  pair('5min', current, 10);
  const run = script => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../scripts', script)], {
    env: process.env, encoding: 'utf8', timeout: 10000,
  });
  const scripts = ['verify-aggregates.mjs', 'verify-post-deploy.mjs'];
  for (const script of scripts) {
    const result = run(script);
    assert.equal(result.status, 0, result.stderr);
    if (script === 'verify-post-deploy.mjs') assert.deepEqual(JSON.parse(result.stdout).excluded_lane_buckets, { '5min': 1 });
    else assert.match(result.stdout, /"5min":1/);
  }
  db.prepare('update client_traffic_by_lane set bytes=11, unknown_bytes=11 where bucket_start_utc=?').run(current);
  for (const script of scripts) {
    const result = run(script);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /all-lane 5min volume differs/);
  }
});
