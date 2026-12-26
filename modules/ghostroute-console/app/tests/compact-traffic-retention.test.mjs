import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { ensureConsoleSchema, pruneOperationalTables, rebuildPreparedWindows } from '../scripts/lib/normalize.mjs';
import { configureTrafficStorage, maintainTrafficStorage, pruneTrafficHistory } from '../scripts/lib/traffic-retention.mjs';
import { pruneSnapshotFiles, pruneSnapshotPayloads } from '../scripts/lib/snapshot-retention.mjs';
import { assertTrafficVolumeContract } from '../scripts/lib/traffic-volume-contract.mjs';
import { budgetHistory } from '../src/lib/server/budget-history.mjs';

const now = '2026-10-31T12:00:00.000Z';
const night = '2026-10-31T01:15:00.000Z';
const nextNight = '2026-11-01T02:29:59.999Z';
const ago = days => new Date(Date.parse(now) - days * 86400000).toISOString();

function fixture(t, legacy = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-traffic-'));
  const env = {
    GHOSTROUTE_CONSOLE_DATA_DIR: dir,
    GHOSTROUTE_TRAFFIC_RETENTION_DAYS: '14',
    GHOSTROUTE_RAW_RETENTION_DAYS: '7',
    GHOSTROUTE_FINE_AGGREGATE_RETENTION_DAYS: '8',
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous == null) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const file = path.join(dir, 'ghostroute.db');
  const db = new Database(file);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  if (legacy) db.exec('create table existing(value text)');
  configureTrafficStorage(db);
  ensureConsoleSchema(db);
  return { db, dir, file };
}

test('compact limits expire paired aggregates, DNS and raw evidence without deleting operator decisions', t => {
  const { db } = fixture(t);
  const old = ago(100);
  db.prepare("insert into console_settings values('budget','{}',?)").run(old);
  db.prepare("insert into audit_log(action,created_at) values('review',?)").run(old);
  for (const status of ['pending', 'approved', 'rejected']) {
    db.prepare(`insert into decision_candidates(candidate_id,proposed_action,status,created_at_utc,updated_at_utc)
      values(?,'review',?,?,?)`).run(status, status, old, old);
  }
  for (const [granularity, suffix, name, limit] of [
    ['5min', '5min', 'bucket', 3], ['hour', 'hourly', 'hour', 14],
    ['week', 'weekly', 'week', 14], ['month', 'monthly', 'month', 14],
  ]) {
    for (const days of [limit, limit + 1]) {
      const at = ago(days);
      for (const prefix of ['client_traffic', 'client_destination_traffic']) {
        db.prepare(`insert into ${prefix}_${suffix}(${name}_msk_key,${name}_start_utc,bytes,unknown_bytes,updated_at_utc)
          values(?,?,5,5,?)`).run(at, at, now);
      }
      for (const [table, lane] of [['client_traffic_by_lane', 'all'], ['client_traffic_by_lane', 'other'], ['client_destination_by_lane', 'other']]) {
        db.prepare(`insert into ${table}(bucket_key,bucket_start_utc,bucket_granularity,traffic_lane,bytes,unknown_bytes,updated_at_utc)
          values(?,?,?,?,5,5,?)`).run(at, at, granularity, lane, now);
      }
    }
  }
  for (const days of [1, 2, 3]) {
    const at = ago(days);
    db.prepare('insert into dns_log_5min(bucket_start_utc,bucket_msk_key) values(?,?)').run(at, at);
    db.prepare('insert into router_traffic_rollups(snapshot_id,collected_at,window_start_utc) values(?,?,?)').run(days, now, at);
  }
  pruneOperationalTables(db, now);
  const count = table => db.prepare(`select count(*) from ${table}`).pluck().get();
  assert.equal(count('console_settings'), 1);
  assert.equal(count('audit_log'), 1);
  assert.deepEqual(db.prepare('select status from decision_candidates order by status').pluck().all(), ['approved', 'rejected']);
  assert.equal(count('dns_log_5min'), 1);
  assert.equal(count('router_traffic_rollups'), 2);
  assert.equal(count('client_destination_traffic_5min'), 1);
  assert.deepEqual(assertTrafficVolumeContract(db, now), { volumeBytes: 20, detailBytes: 20, excludedLaneBuckets: {} });
  db.prepare("insert into client_traffic_by_lane(bucket_key,bucket_start_utc,bucket_granularity,traffic_lane) values('broken',?,'5min','all')").run(ago(10));
  assert.throws(() => assertTrafficVolumeContract(db, now), /unpaired UTC bucket/);
});

test('a full billing cycle survives a gap in fine history, without old destination detail', t => {
  const { db } = fixture(t);
  const insertCounter = db.prepare(`insert into client_counter_daily(
    day_start_utc,day_msk_key,client_key,client_label,channel,bytes,via_vps_bytes,direct_bytes,
    unknown_bytes,flows,last_seen_utc,confidence) values(?,?,'test','Fixture','LAN',10,0,10,0,1,?,'observed')`);
  for (const days of [32, 31, 16]) {
    const at = ago(days);
    insertCounter.run(at, at.slice(0, 10), now);
  }
  for (let day = 0; day <= 30; day++) {
    const key = new Date(Date.UTC(2026, 9, day)).toISOString().slice(0, 10);
    const at = new Date(Date.UTC(2026, 9, day - 1, 21)).toISOString();
    db.prepare(`insert into client_traffic_daily(day_msk_key,day_start_utc,client_key,bytes,via_vps_bytes,updated_at_utc)
      values(?,?,'test',10,10,?)`).run(key, at, now);
    db.prepare(`insert into client_traffic_by_lane(bucket_key,bucket_start_utc,bucket_granularity,traffic_lane,bytes,via_vps_bytes,destinations_count,top_destinations_json)
      values(?,?,'day','all',10,10,1,'[{}]')`).run(key, at);
    db.prepare(`insert into client_destination_traffic_daily(day_msk_key,day_start_utc,updated_at_utc) values(?,?,?)`).run(key, at, now);
  }
  pruneOperationalTables(db, now);
  rebuildPreparedWindows(db, now);
  pruneTrafficHistory(db, now, { aggregatesOnly: true });
  assert.equal(budgetHistory(db, 'today', 'client', 1, new Date(now)).forecast, 310);
  assert.equal(db.prepare('select count(*) from client_traffic_daily').pluck().get(), 30);
  assert.deepEqual(db.prepare('select day_start_utc from client_counter_daily order by 1').pluck().all(), [ago(31), ago(16)]);
  assert.equal(db.prepare("select count(*) from client_destination_traffic_daily where day_start_utc < ?").pluck().get(ago(14)), 0);
  assert.equal(db.prepare("select count(*) from client_traffic_by_lane where bucket_start_utc < ? and (destinations_count != 0 or top_destinations_json != '[]')").pluck().get(ago(14)), 0);
  assert.deepEqual(assertTrafficVolumeContract(db, now).excludedLaneBuckets, {});
});

test('after two weeks offline a full pass preserves billing totals and evicts replayed or cached detail', t => {
  const { db } = fixture(t);
  const old = ago(15);
  db.prepare(`insert into client_traffic_daily(day_msk_key,day_start_utc,client_key,bytes,via_vps_bytes,updated_at_utc)
    values('2026-10-16',?,'test',10,10,?)`).run(old, old);
  db.prepare(`insert into client_traffic_by_lane(bucket_key,bucket_start_utc,bucket_granularity,traffic_lane,bytes,via_vps_bytes,destinations_count,top_destinations_json)
    values('2026-10-16',?,'day','all',10,10,1,'["expired.invalid"]')`).run(old);
  db.prepare(`insert into client_destination_traffic_daily(day_msk_key,day_start_utc,destination_key,bytes,updated_at_utc)
    values('2026-10-16',?,'expired.invalid',10,?)`).run(old, old);
  db.prepare(`insert into traffic_window_snapshots(kind,window,traffic_class,window_start_utc,window_end_utc,
    source_version,computed_at_utc,payload_json) values('dashboard','month','all',?,?,'old',?,'{"destination":"expired.invalid"}')`).run(old, old, old);
  db.prepare(`insert into normalized_flows(snapshot_id,snapshot_type,collected_at,event_ts_utc,traffic_class,raw_json)
    values(1,'traffic_facts',?,?,'client','{"destination":"expired.invalid"}')`).run(now, old);
  db.prepare(`insert into normalized_dns(snapshot_id,collected_at,event_ts_utc,domain,raw_json)
    values(1,?,?,'expired.invalid','{}')`).run(now, old);
  pruneOperationalTables(db, now);
  rebuildPreparedWindows(db, now);
  pruneTrafficHistory(db, now, { aggregatesOnly: true });
  assert.equal(maintainTrafficStorage(db, now), null);
  assert.equal(db.prepare('select sum(bytes) from client_traffic_daily').pluck().get(), 10);
  assert.equal(budgetHistory(db, 'today', 'client', 1, new Date(now)).forecast, null);
  for (const table of ['normalized_dns', 'normalized_flows', 'client_destination_traffic_daily']) {
    assert.equal(db.prepare(`select count(*) from ${table}`).pluck().get(), 0);
  }
  assert.equal(db.prepare("select count(*) from traffic_window_snapshots where payload_json like '%expired.invalid%'").pluck().get(), 0);
  assert.equal(db.prepare("select top_destinations_json from client_traffic_by_lane where bucket_granularity='day'").pluck().get(), '[]');
  assert.deepEqual(assertTrafficVolumeContract(db, now), { volumeBytes: 10, detailBytes: 0, excludedLaneBuckets: {} });
});

test('only current-day traffic JSON and cold non-traffic sources keep a latest payload', t => {
  const { db, dir } = fixture(t);
  const snapshots = path.join(dir, 'snapshots');
  fs.mkdirSync(snapshots);
  for (const [type, days] of [['traffic_summary', 1], ['traffic_summary', 1.5], ['traffic_facts', 1.5], ['health', 2]]) {
    const file = path.join(snapshots, type + '-' + days + '.json');
    fs.writeFileSync(file, '{}');
    fs.utimesSync(file, new Date(ago(days)), new Date(ago(days)));
    db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'fixture',?,'{}')").run(type, ago(days), file);
  }
  assert.equal(pruneSnapshotPayloads(db, now), 2);
  assert.equal(pruneSnapshotFiles(db, snapshots, now), 2);
  assert.deepEqual(fs.readdirSync(snapshots).sort(), ['health-2.json', 'traffic_summary-1.json']);
  assert.equal(db.prepare("select count(*) from snapshots where payload_json != '' and type != 'health' and collected_at < ?").pluck().get(ago(1)), 0);
});

test('indexed DNS cleanup handles fallback timestamps, exact boundaries and out-of-order collection', t => {
  const { db } = fixture(t);
  const add = db.prepare(`insert into normalized_dns(snapshot_id,collected_at,event_ts_utc,raw_json)
    values(?,?,?,'{}')`);
  add.run(1, ago(1), ago(3));
  add.run(2, ago(2), ago(2));
  add.run(3, ago(2), '');
  add.run(4, ago(3), '');
  add.run(5, ago(1), ago(3).replace('.000Z', '+00:00'));
  add.run(6, ago(3), ago(1));
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = sql => {
    if (/delete from normalized_dns|delete from client_destination_by_lane|delete from dns_log_hourly/.test(sql)) {
      plans.push(prepare('explain query plan ' + sql).all(...Array(sql.match(/< \?/g).length).fill(now))
        .map(row => row.detail).join(' '));
    }
    return prepare(sql);
  };
  pruneOperationalTables(db, now);
  assert.deepEqual(db.prepare('select snapshot_id from normalized_dns order by 1').pluck().all(), [2, 3]);
  for (const index of ['idx_normalized_dns_utc', 'idx_cdl_utc', 'idx_dlh_utc']) {
    assert.ok(plans.some(plan => plan.includes('SEARCH') && plan.includes(index)), plans.join('\n'));
  }
});

test('nightly maintenance uses the Moscow window, persists across restart and defers on pinned WAL', t => {
  const { db, file } = fixture(t);
  assert.equal(maintainTrafficStorage(db, '2026-10-31T01:14:59.999Z'), null);
  assert.equal(maintainTrafficStorage(db, '2026-10-31T02:30:00.000Z'), null);
  assert.equal(db.prepare("select 1 from sqlite_schema where name='traffic_maintenance'").get(), undefined);
  assert.equal(db.pragma('journal_size_limit', { simple: true }), 64 * 1024 * 1024);
  assert.equal(db.pragma('auto_vacuum', { simple: true }), 2);
  db.exec('create table scratch(value blob); insert into scratch values(zeroblob(524288)); delete from scratch');
  const free = db.pragma('freelist_count', { simple: true });
  const result = maintainTrafficStorage(db, night);
  assert.ok(result.freePages < free);
  assert.equal(result.busy, false);
  const reopened = new Database(file);
  try {
    assert.equal(maintainTrafficStorage(reopened, '2026-10-31T05:10:00+03:00'), null);
  } finally { reopened.close(); }
  const completed = db.prepare('select completed_at from traffic_maintenance').pluck();
  const reader = new Database(file, { readonly: true });
  db.pragma('busy_timeout = 725');
  const timeout = db.pragma('busy_timeout', { simple: true });
  try {
    reader.exec('begin; select * from traffic_maintenance');
    db.exec('insert into scratch values(zeroblob(524288)); delete from scratch');
    const pinned = db.pragma('freelist_count', { simple: true });
    assert.equal(maintainTrafficStorage(db, nextNight).busy, true);
    assert.equal(db.pragma('freelist_count', { simple: true }), pinned);
    assert.equal(completed.get(), night);
    assert.equal(db.pragma('busy_timeout', { simple: true }), timeout);
  } finally { reader.close(); }
  assert.equal(maintainTrafficStorage(db, nextNight).busy, false);
  assert.equal(completed.get(), nextNight);
  assert.equal(maintainTrafficStorage(db, nextNight), null);
  assert.equal(maintainTrafficStorage(db, night), null);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('a failed completion marker rolls back reclamation and a missed window waits until the next night', t => {
  const { db } = fixture(t);
  db.exec(`create table traffic_maintenance (id integer primary key, completed_at text not null);
    create trigger reject_success before insert on traffic_maintenance begin select raise(abort,'fixture'); end;
    create table scratch(value blob); insert into scratch values(zeroblob(524288)); delete from scratch`);
  const free = db.pragma('freelist_count', { simple: true });
  assert.throws(() => maintainTrafficStorage(db, night), /fixture/);
  assert.equal(db.pragma('busy_timeout', { simple: true }), 10000);
  assert.equal(db.pragma('freelist_count', { simple: true }), free);
  db.exec('drop trigger reject_success');
  assert.equal(maintainTrafficStorage(db, now), null);
  assert.equal(db.prepare('select completed_at from traffic_maintenance').get(), undefined);
  assert.equal(maintainTrafficStorage(db, nextNight).busy, false);
});

test('existing storage stays reusable without a full VACUUM and verify:aggregates succeeds after maintenance', t => {
  const { db } = fixture(t, true);
  const current = new Date().toISOString();
  db.exec("insert into existing values('preserve')");
  db.prepare("insert into client_traffic_5min(bucket_msk_key,bucket_start_utc) values('old','2000-01-01T00:00:00.000Z')").run();
  db.prepare("insert into client_traffic_by_lane(bucket_key,bucket_start_utc,bucket_granularity,traffic_lane) values('old','2000-01-01T00:00:00.000Z','5min','all')").run();
  pruneOperationalTables(db, current);
  rebuildPreparedWindows(db, current);
  pruneTrafficHistory(db, current, { aggregatesOnly: true });
  assert.equal(maintainTrafficStorage(db, night).incremental, false);
  assert.equal(db.prepare('select value from existing').pluck().get(), 'preserve');
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../scripts/verify-aggregates.mjs')], {
    env: process.env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
});
