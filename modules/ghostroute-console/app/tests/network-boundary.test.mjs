import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureConsoleSchema, normalizeSnapshot } from "../scripts/lib/normalize.mjs";
import { pruneTrafficHistory } from "../scripts/lib/traffic-retention.mjs";
import { networkBoundary, recordNetworkBoundary } from "../src/lib/network-boundary.mjs";

const start = "2026-06-02T00:00:00+03:00";
const now = new Date("2026-06-02T10:00:00+03:00");

function dbFor(t) {
  const db = new Database(":memory:");
  ensureConsoleSchema(db);
  t.after(() => db.close());
  return db;
}

function snapshot(from = start, to = now.toISOString(), rx = 70) {
  return {
    source: { command: "traffic-summary", period: "today" },
    network_boundary: {
      internet: { from, to, status: "observed", rx_bytes: rx, tx_bytes: 30, total_bytes: rx + 30 },
      local: { from, to, status: "observed", total_bytes: 800000 },
    },
    totals: { client_observed_bytes: 170, wan_bytes: 9999 },
  };
}

test("latest cumulative readings replace earlier values per scope, independent of client counters", t => {
  const db = dbFor(t);
  const newer = snapshot();
  newer.network_boundary.local.total_bytes = 0;
  for (const id of [1, 2]) normalizeSnapshot(db, id, "traffic_summary", now.toISOString(), newer);
  recordNetworkBoundary(db, now.toISOString(), snapshot(start, "2026-06-02T09:00:00+03:00", 40));
  const { internet, local } = networkBoundary(db, "today", now);
  assert.equal(internet.total_bytes, 100);
  assert.equal(internet.rx_bytes, 70);
  assert.equal(internet.tx_bytes, 30);
  assert.equal(internet.status, "observed");
  assert.equal(local.total_bytes, 0);
  assert.equal(local.status, "observed");
  assert.equal(networkBoundary(db, "today", new Date(+now + 1800000)).internet.status, "partial");
});

test("invalid, legacy, out-of-window and inconsistent observations never become measured zero", t => {
  const db = dbFor(t);
  const write = value => recordNetworkBoundary(db, now.toISOString(), value);
  write({ totals: { wan_bytes: 234, client_observed_bytes: 110 } });
  write({ ...snapshot(), window: { from: now.toISOString() } });
  write({ ...snapshot(), source: { command: "traffic-summary", period: "recent" } });
  write(snapshot("2026-06-01T22:00:00+03:00"));
  write(snapshot(start, "2026-06-03T03:00:00+03:00"));
  const broken = snapshot();
  broken.network_boundary.internet.total_bytes++;
  broken.network_boundary.local.total_bytes = -1;
  write(broken);
  const { internet, local } = networkBoundary(db, "today", now);
  assert.equal(internet.status, "unavailable");
  assert.equal(local.total_bytes, null);
  assert.equal(internet.rx_bytes, null);
});

test("calendar periods use distinct Moscow days and expose gaps, expiry and scope loss", t => {
  const db = dbFor(t);
  const monday = snapshot("2026-06-01T00:00:00+03:00", start, 20);
  recordNetworkBoundary(db, now.toISOString(), monday);
  const tuesday = snapshot();
  delete tuesday.network_boundary.local;
  recordNetworkBoundary(db, now.toISOString(), tuesday);
  const week = networkBoundary(db, "week", now);
  assert.equal(week.days, 2);
  assert.equal(week.internet.total_bytes, 150);
  assert.equal(week.internet.status, "observed");
  assert.equal(week.local.status, "partial");
  assert.equal(networkBoundary(db, "today", now).local.total_bytes, null);
  assert.equal(networkBoundary(db, "month", now).local.total_bytes, 800000);
  pruneTrafficHistory(db, "2027-01-01T00:00:00Z");
  assert.equal(networkBoundary(db, "week", now).internet.total_bytes, null);
});
