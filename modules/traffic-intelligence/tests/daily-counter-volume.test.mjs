import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { DAILY_COUNTER_VOLUME_TABLE, dailyVolumeSource, retainedVolumeRows } from "../lib/accounting/daily-counter-volume.mjs";

const sunday = "2026-05-30T21:00:00.000Z";
const monday = "2026-05-31T21:00:00.000Z";
const tuesday = "2026-06-01T21:00:00.000Z";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`create table client_traffic_daily (
    day_start_utc text, day_msk_key text, client_key text, client_label text, channel text,
    traffic_class text, bytes integer, confidence text, route text, flows integer,
    direct_bytes integer, via_vps_bytes integer, unknown_bytes integer, observed_bytes integer, attributed_bytes integer
  )`);
  const sample = db.prepare(`insert into client_traffic_daily values
    (?, ?, ?, 'Fixture', ?, ?, ?, 'observed', 'Unknown', 1, 0, 0, ?, ?, 0)`);
  sample.run(sunday, "2026-05-31", "one", "local", "client", 7, 7, 7);
  for (const [client, channel, trafficClass, bytes] of [
    ["one", "local", "client", 42], ["one", "local", "personal_cloud", 11],
    ["one", "other", "client", 13], ["two", "local", "client", 17],
  ]) sample.run(monday, "2026-06-01", client, channel, trafficClass, bytes, bytes, bytes);
  return db;
}

function counters(db) {
  db.exec(DAILY_COUNTER_VOLUME_TABLE);
  return db.prepare(`insert into client_counter_daily
    (day_start_utc, day_msk_key, client_key, client_label, channel, confidence,
     bytes, via_vps_bytes, direct_bytes, unknown_bytes, flows, last_seen_utc)
    values (?, '2026-06-01', ?, 'Fixture', 'local', 'exact', ?, ?, ?, ?, 1, '2026-06-01T01:00:00.000Z')`);
}

test("selection applies to one Moscow day, client and channel before grouping", t => {
  const db = fixture(t);
  assert.equal(dailyVolumeSource(db), "client_traffic_daily");
  const insert = counters(db);
  insert.run(monday, "one", 100, 25, 70, 5);
  insert.run(monday, "three", 19, 0, 19, 0);
  const daily = [...retainedVolumeRows(db, monday, tuesday)];
  assert.deepEqual(daily.filter(r => !r.covered_by_counter).map(r => r.bytes).sort((a,b) => a-b), [13,17,19,100]);
  assert.deepEqual(daily.filter(r => r.covered_by_counter).map(r => r.bytes), [11]);
  assert.equal(daily.find(r => r.bytes === 100).route, "Mixed");
  assert.equal(daily.find(r => r.bytes === 19).route, "Direct");
  assert.deepEqual([...retainedVolumeRows(db, sunday, monday)].map(r => r.bytes), [7]);
  assert.equal(db.prepare(`select sum(bytes) b from ${dailyVolumeSource(db)}`).get().b, 156);
  assert.equal(dailyVolumeSource(db, "personal_cloud"), "client_traffic_daily");
  assert.equal(db.prepare("select sum(bytes) b from client_traffic_daily").get().b, 90);
});

test("stored day totals reject duplicate identities, invalid routes and negative corrections", t => {
  const db = fixture(t);
  const insert = counters(db);
  insert.run(monday, "one", 20, 20, 0, 0);
  assert.throws(() => insert.run(monday, "one", 20, 20, 0, 0), /UNIQUE/);
  assert.throws(() => insert.run(monday, "bad", 20, 10, 0, 0), /CHECK/);
  assert.throws(() => insert.run(monday, "bad", 20, 21, -1, 0), /CHECK/);
  assert.equal([...retainedVolumeRows(db, monday, tuesday)].find(r => r.bytes === 20).route, "VPS");
});
