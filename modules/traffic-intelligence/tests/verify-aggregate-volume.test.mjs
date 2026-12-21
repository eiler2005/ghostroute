import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DAILY_COUNTER_VOLUME_TABLE } from "../lib/accounting/daily-counter-volume.mjs";
import { observedVolume } from "../lib/accounting/verify-aggregate-volume.mjs";

test("verification replaces overlapping daily volume without consuming destination evidence", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const past = "2026-02-14T21:00:00.000Z";
  const today = "2026-02-15T21:00:00.000Z";
  const fine = "2026-02-16T08:00:00.000Z";
  const end = "2026-02-16T11:00:00.000Z";
  db.exec(`
    create table client_traffic_daily(
      day_start_utc text, day_msk_key text, client_key text, client_label text, channel text,
      confidence text, traffic_class text, bytes integer, via_vps_bytes integer, direct_bytes integer,
      unknown_bytes integer, flows integer, route text, observed_bytes integer, attributed_bytes integer
    );
    create table client_traffic_hourly(
      hour_start_utc text, client_key text, channel text, confidence text, traffic_class text, bytes integer
    );
    create table client_traffic_5min(
      bucket_start_utc text, client_key text, channel text, confidence text, traffic_class text, bytes integer
    );
    create table client_destination_traffic_5min(bucket_start_utc text, client_key text, bytes integer);
  `);
  db.prepare("insert into client_traffic_daily values (?, '2026-02-15', 'device', 'Device', 'LAN', 'exact', 'client', 100,100,0,0,1,'VPS',100,0)").run(past);
  db.prepare("insert into client_traffic_hourly values (?, 'device', 'LAN', 'exact', 'client', 60)").run(today);
  const putFact = db.prepare("insert into client_traffic_5min values (?, 'device', ?, ?, ?, ?)");
  putFact.run(fine, "LAN", "exact", "client", 20);
  putFact.run(fine, "LAN", "exact", "personal_cloud", 25);
  putFact.run(fine, "Other", "exact", "client", 40);
  putFact.run(fine, "Other", "exact", "personal_cloud", 10);
  putFact.run(fine, "Other", "exact", "service_background", 90);
  putFact.run(fine, "Other", "dns-interest", "client", 90);
  db.prepare("insert into client_destination_traffic_5min values (?, 'detail-only', 700)").run(fine);

  const segments = [
    { layer: "daily", start: past, end: today },
    { layer: "hourly", start: today, end: fine },
    { layer: "5min", start: fine, end },
  ];
  const keys = new Set(["device", "detail-only"]);
  const counters = [{ client_key: "device", channel: "LAN", confidence: "exact", bytes: 130 }];
  assert.equal(observedVolume(db, segments, "client", keys, counters), 270);
  assert.equal(observedVolume(db, segments, "all", keys, counters), 280);
  assert.equal(observedVolume(db, segments.slice(1), "all", keys, counters), 180);

  db.exec(DAILY_COUNTER_VOLUME_TABLE);
  db.prepare("insert into client_counter_daily values (?, '2026-02-15', 'device', 'Device', 'LAN', 'exact', 125,125,0,0,1,?)").run(past, past);
  assert.equal(observedVolume(db, segments, "client", keys, counters), 295);
  assert.equal(observedVolume(db, segments, "all", keys, counters), 305);
});
