import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { channelTrafficFromSegments, channelTrafficHistory } from '../src/lib/channel-traffic.mjs';
import { DAILY_COUNTER_VOLUME_TABLE } from '../../../traffic-intelligence/lib/accounting/daily-counter-volume.mjs';

test('keeps one device on different channels separate without adding detailed lanes twice', () => {
  const db = new Database(':memory:');
  db.exec('create table client_traffic_by_lane (bucket_granularity text, bucket_start_utc text, client_key text, channel text, traffic_lane text, bytes integer)');
  const insert = db.prepare('insert into client_traffic_by_lane values (?, ?, ?, ?, ?, ?)');
  insert.run('5min', '2026-01-01T00:00:00Z', 'device', 'Channel anyT', 'all', 100);
  insert.run('5min', '2026-01-01T00:00:00Z', 'device', 'Channel anyT', 'client_observed', 100);
  insert.run('5min', '2026-01-01T00:00:00Z', 'device', 'Channel Snell', 'all', 40);
  insert.run('5min', '2026-01-02T00:00:00Z', 'device', 'Channel Snell', 'all', 900);
  assert.deepEqual(channelTrafficFromSegments(db, [{ granularity: '5min', start: '2026-01-01', end: '2026-01-02' }]), [
    { channel: 'Channel anyT', bytes: 100 }, { channel: 'Channel Snell', bytes: 40 },
  ]);
  db.close();
});

test('daily history sums channels and client profiles without including detailed lanes', () => {
  const db = new Database(':memory:');
  db.exec('create table client_traffic_by_lane (bucket_granularity text, bucket_start_utc text, bucket_key text, client_key text, client_label text, channel text, traffic_lane text, bytes integer)');
  const add = db.prepare('insert into client_traffic_by_lane values (?, ?, ?, ?, ?, ?, ?, ?)');
  add.run('day', '2026-01-01T00:00:00Z', '2026-01-01', 'profile', 'Client', 'Channel anyT', 'all', 100);
  add.run('day', '2026-01-01T00:00:00Z', '2026-01-01', 'profile', 'Client', 'Channel anyT', 'detail', 100);
  add.run('day', '2026-01-01T00:00:00Z', '2026-01-01', 'profile', 'Client', 'Channel Snell', 'all', 40);
  add.run('day', '2026-01-02T00:00:00Z', '2026-01-02', 'profile', 'Client', 'Channel anyT', 'all', 20);
  const history = channelTrafficHistory(db, '2026-01-01', '2026-01-03');
  assert.deepEqual(history.daily.map((row) => row.bytes), [20, 100, 40]);
  assert.deepEqual(history.clients, [{ client: 'profile', label: 'Client', bytes: 160 }]);
  assert.equal(channelTrafficHistory(db, '2026-01-01', '2026-01-03', 'other').daily.length, 0);
  assert.equal(channelTrafficHistory(db, '2026-01-01', '2026-01-03', 'profile').daily.length, 3);
  db.close();
});

test('only channel history replaces matching daily client counters and keeps other channels and days', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    create table client_traffic_daily(
      day_msk_key text, day_start_utc text, client_key text, client_label text, channel text,
      route text, traffic_class text, bytes integer, via_vps_bytes integer, direct_bytes integer,
      unknown_bytes integer, flows integer, confidence text, observed_bytes integer, attributed_bytes integer
    );
    insert into client_traffic_daily values
      ('2026-02-15','2026-02-14T21:00:00.000Z','device','Device','LAN','VPS','client',100,100,0,0,2,'exact',100,0),
      ('2026-02-15','2026-02-14T21:00:00.000Z','device','Device','LAN','VPS','personal_cloud',5,5,0,0,1,'exact',5,0),
      ('2026-02-15','2026-02-14T21:00:00.000Z','device','Device','Other','VPS','client',40,40,0,0,1,'exact',40,0),
      ('2026-02-15','2026-02-14T21:00:00.000Z','service','Service','LAN','VPS','service_background',20,20,0,0,1,'exact',20,0),
      ('2026-02-16','2026-02-15T21:00:00.000Z','device','Device','LAN','VPS','client',30,30,0,0,1,'exact',30,0);
  `);
  const start = '2026-02-14T21:00:00.000Z';
  const end = '2026-02-16T21:00:00.000Z';
  const legacy = channelTrafficHistory(db, start, end);
  assert.deepEqual(legacy.daily.map(row => row.bytes), [30, 125, 40]);
  db.exec(`
    ${DAILY_COUNTER_VOLUME_TABLE}
    insert into client_counter_daily values
      ('2026-02-14T21:00:00.000Z','2026-02-15','device','Device','LAN','exact',130,130,0,0,2,'2026-02-15T20:55:00.000Z');
  `);
  const history = channelTrafficHistory(db, start, end);
  assert.deepEqual(history.daily, [
    { day: '2026-02-16', channel: 'LAN', bytes: 30 },
    { day: '2026-02-15', channel: 'LAN', bytes: 150 },
    { day: '2026-02-15', channel: 'Other', bytes: 40 },
  ]);
  assert.deepEqual(history.clients.map(row => [row.client, row.bytes]), [['device', 200], ['service', 20]]);
  assert.deepEqual(channelTrafficHistory(db, start, end, 'device').daily.map(row => row.bytes), [30, 130, 40]);
  assert.deepEqual(channelTrafficFromSegments(db, [{ granularity: 'day', start, end }]), [
    { channel: 'LAN', bytes: 155 }, { channel: 'Other', bytes: 40 },
  ]);
});
