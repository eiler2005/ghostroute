import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { budgetHistory } from "../src/lib/server/budget-history.mjs";
import { DAILY_COUNTER_VOLUME_TABLE } from "../../../traffic-intelligence/lib/accounting/daily-counter-volume.mjs";

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    create table client_traffic_daily(day_msk_key text, via_vps_bytes integer, traffic_class text);
    create table client_traffic_hourly(hour_msk_key text, hour_start_utc text, route text, bytes integer,
      flows integer, client_key text, updated_at_utc text, traffic_class text);
  `);
  return db;
}

test("budget clamps monthly resets and never projects across a missing completed day", t => {
  const db = fixture(t);
  const at = iso => budgetHistory(db, "today", "client", 31, new Date(iso));
  const feb = at("2024-02-28T21:00:00Z");
  assert.deepEqual(feb.cycle, { start: "2024-02-29", end: "2024-03-31" });
  assert.equal(feb.forecast, null);
  assert.deepEqual(at("2026-02-28T06:00:00Z").cycle, { start: "2026-02-28", end: "2026-03-31" });
  db.exec("insert into client_traffic_daily values ('2026-02-28',10,'client'),('2026-03-02',999,'client')");
  assert.equal(at("2026-03-02T09:00:00Z").forecast, null);
  db.exec("insert into client_traffic_daily values ('2026-03-01',30,'client')");
  assert.equal(at("2026-03-02T09:00:00Z").forecast, 620);
});

test("Moscow midnight, midmonth reset, selected period and class share one history", t => {
  const db = fixture(t);
  db.exec(`
    insert into client_traffic_daily values ('2026-02-15',10,'client'),('2026-02-15',50,'service_background');
    insert into client_traffic_hourly values
      ('2026-02-15T23','2026-02-15T20:00:00.000Z','VPS',10,1,'a','','client'),
      ('2026-02-16T00','2026-02-15T21:00:00.000Z','VPS',30,1,'a','','client'),
      ('2026-02-16T00','2026-02-15T21:00:00.000Z','VPS',20,1,'b','','service_background');
  `);
  const now = new Date("2026-02-15T21:05:00Z");
  const history = budgetHistory(db, "today", "client", 15, now);
  assert.equal(history.forecast, 280);
  assert.equal(history.daily.length, 1);
  assert.equal(history.daily[0].day, "2026-02-16");
  assert.equal(history.daily[0].routes.VPS, 30);
  const all = budgetHistory(db, "month", "all", 15, now);
  assert.equal(all.daily.length, 2);
  assert.equal(all.daily[1].routes.VPS, 50);
  assert.equal(all.forecast, 1680);
});

test("budget uses each completed day's preferred volume while hourly history stays raw", t => {
  const db = fixture(t);
  db.exec(`
    drop table client_traffic_daily;
    create table client_traffic_daily(
      day_msk_key text, day_start_utc text, client_key text, client_label text, channel text,
      route text, traffic_class text, bytes integer, via_vps_bytes integer, direct_bytes integer,
      unknown_bytes integer, flows integer, confidence text
    );
    insert into client_traffic_daily values
      ('2026-02-15','2026-02-14T21:00:00.000Z','device','Device','LAN','VPS','client',100,100,0,0,2,'exact'),
      ('2026-02-15','2026-02-14T21:00:00.000Z','other','Other','LAN','VPS','service_background',50,50,0,0,1,'exact'),
      ('2026-02-16','2026-02-15T21:00:00.000Z','device','Device','LAN','VPS','client',30,30,0,0,1,'exact'),
      ('2026-02-16','2026-02-15T21:00:00.000Z','other','Other','LAN','VPS','service_background',20,20,0,0,1,'exact');
    insert into client_traffic_hourly values
      ('2026-02-15T00','2026-02-14T21:00:00.000Z','VPS',100,2,'device','','client');
    alter table client_traffic_daily add column observed_bytes integer not null default 0;
    alter table client_traffic_daily add column attributed_bytes integer not null default 0;
    ${DAILY_COUNTER_VOLUME_TABLE}
  `);
  const now = new Date("2026-02-17T01:00:00.000Z");
  const history = (trafficClass) => budgetHistory(db, "month", trafficClass, 15, now);
  assert.equal(history("client").forecast, 1820);
  assert.equal(history("all").forecast, 2800);
  assert.equal(history("service_background").forecast, 980);
  db.exec(`
    insert into client_counter_daily values
      ('2026-02-14T21:00:00.000Z','2026-02-15','device','Device','LAN','exact',130,130,0,0,2,'2026-02-15T20:55:00.000Z'),
      ('2026-02-16T21:00:00.000Z','2026-02-17','device','Device','LAN','exact',990,990,0,0,2,'2026-02-17T00:55:00.000Z');
  `);
  assert.equal(history("client").forecast, 2240);
  assert.equal(history("all").forecast, 3220);
  assert.equal(history("service_background").forecast, 980);
  assert.deepEqual(history("client").daily, [{ day: "2026-02-15", routes: { VPS: 100, Direct: 0, Mixed: 0, Unknown: 0 } }]);
});
