import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { budgetHistory } from "../src/lib/server/budget-history.mjs";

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
