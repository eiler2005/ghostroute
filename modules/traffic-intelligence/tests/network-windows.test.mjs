import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  NETWORK_BOUNDARY_TABLE,
  recordNetworkBoundary,
  networkBoundary,
  networkOverview,
} from "../lib/accounting/network-boundary.mjs";

const H = 3600000;
const M = 60000;
const mskDay = (y, mo, d) => new Date(Date.UTC(y, mo - 1, d) - 3 * H).toISOString();
const plus = (base, ms) => new Date(Date.parse(base) + ms).toISOString();

function makeDb(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(NETWORK_BOUNDARY_TABLE);
  return db;
}

function summary({ internet, local, windowFrom } = {}) {
  const payload = { source: { command: "traffic-summary", period: "today" }, network_boundary: {} };
  if (internet) payload.network_boundary.internet = internet;
  if (local) payload.network_boundary.local = local;
  if (windowFrom) payload.window = { from: windowFrom };
  return payload;
}

const row = (from, to, total, extra = {}) => ({ status: "observed", from, to, total_bytes: total, ...extra });
const wanRow = (from, to, total, rx) => row(from, to, total, { rx_bytes: rx, tx_bytes: total - rx });

test("partial zero-byte LAN is kept and missing WAN stays unavailable", t => {
  const db = makeDb(t);
  const day = mskDay(2026, 12, 20);
  recordNetworkBoundary(db, plus(day, 11 * H), summary({
    local: row(day, plus(day, 11 * H), 0, { status: "partial" }),
  }));
  const b = networkBoundary(db, "today", new Date(plus(day, 12 * H)));
  assert.equal(b.days, 1);
  assert.equal(b.local.status, "partial");
  assert.equal(b.local.total_bytes, 0);
  assert.equal(b.local.rx_bytes, null);
  assert.equal(b.local.tx_bytes, null);
  assert.equal(b.local.from, day);
  assert.equal(b.local.to, plus(day, 11 * H));
  assert.equal(b.internet.status, "unavailable");
  assert.equal(b.internet.total_bytes, null);
  assert.equal(b.internet.from, null);
  assert.equal(b.internet.to, null);
});

test("mixed Z/+03:00 offsets normalize and naive collectedAt and pre-window rows are dropped", t => {
  const db = makeDb(t);
  const day = mskDay(2026, 12, 20);
  recordNetworkBoundary(db, "2026-12-20T07:30:00Z", summary({
    internet: wanRow("2026-12-20T00:00:00+03:00", "2026-12-20T10:30:00+03:00", 900, 400),
    local: row("2026-12-19T23:50:00+03:00", "2026-12-20T10:30:00+03:00", 50),
    windowFrom: "2026-12-20T00:00:00+03:00",
  }));
  const stored = db.prepare("select * from network_boundary_daily where scope = 'internet'").get();
  assert.equal(Date.parse(stored.day_start_utc), Date.parse(day));
  assert.equal(stored.start_utc, day);
  assert.equal(stored.end_utc, plus(day, 10.5 * H));
  assert.equal(stored.tx_bytes, 500);
  assert.equal(db.prepare("select count(*) as n from network_boundary_daily where scope = 'local'").get().n, 0);
  recordNetworkBoundary(db, "2026-12-20T08:00:00", summary({ local: row(day, plus(day, 11 * H), 77) }));
  assert.equal(networkBoundary(db, "today", new Date(plus(day, 12 * H))).local.status, "unavailable");
});

test("end up to 60s past collection is accepted and beyond that and non-positive spans are rejected", t => {
  const db = makeDb(t);
  const day = mskDay(2026, 12, 20);
  const now = new Date("2026-12-20T09:01:00Z");
  recordNetworkBoundary(db, "2026-12-20T09:00:00Z", summary({
    internet: wanRow(day, "2026-12-20T09:01:00.000Z", 100, 40),
    local: row("2026-12-20T09:00:00Z", "2026-12-20T09:00:00Z", 5),
  }));
  assert.equal(networkBoundary(db, "today", now).internet.total_bytes, 100);
  recordNetworkBoundary(db, "2026-12-20T09:00:00Z", summary({
    internet: wanRow(day, "2026-12-20T09:01:00.001Z", 999, 500),
    local: row("2026-12-20T09:02:00Z", "2026-12-20T09:01:00Z", 5),
  }));
  const b = networkBoundary(db, "today", now);
  assert.equal(b.internet.total_bytes, 100);
  assert.equal(b.internet.to, "2026-12-20T09:01:00.000Z");
  assert.equal(b.local.status, "unavailable");
});

test("WAN requires rx+tx === total and LAN ignores direction fields", t => {
  const db = makeDb(t);
  const day = mskDay(2026, 12, 20);
  const to = plus(day, 11 * H);
  const now = new Date(plus(day, 12 * H));
  recordNetworkBoundary(db, to, summary({
    internet: row(day, to, 1000, { rx_bytes: 600, tx_bytes: 300 }),
    local: row(day, to, 1000, { rx_bytes: "junk", tx_bytes: -5 }),
  }));
  let b = networkBoundary(db, "today", now);
  assert.equal(b.internet.status, "unavailable");
  assert.equal(b.local.total_bytes, 1000);
  assert.equal(b.local.rx_bytes, null);
  recordNetworkBoundary(db, to, summary({ internet: row(day, to, 1000, { rx_bytes: 600 }) }));
  recordNetworkBoundary(db, to, summary({ internet: row(day, to, 1000, { rx_bytes: -1, tx_bytes: 1001 }) }));
  assert.equal(networkBoundary(db, "today", now).internet.status, "unavailable");
  recordNetworkBoundary(db, to, summary({ internet: wanRow(day, to, 1000, 600) }));
  b = networkBoundary(db, "today", now);
  assert.equal(b.internet.total_bytes, 1000);
  assert.equal(b.internet.rx_bytes, 600);
  assert.equal(b.internet.tx_bytes, 400);
});

test("row may end exactly at MSK midnight but must not cross it", t => {
  const db = makeDb(t);
  const day = mskDay(2026, 12, 19);
  const midnight = mskDay(2026, 12, 20);
  recordNetworkBoundary(db, plus(midnight, 30000), summary({ internet: wanRow(day, midnight, 500, 200) }));
  const stored = db.prepare("select * from network_boundary_daily where scope = 'internet'").get();
  assert.equal(Date.parse(stored.day_start_utc), Date.parse(day));
  assert.equal(stored.end_utc, midnight);
  assert.equal(stored.total_bytes, 500);
  recordNetworkBoundary(db, plus(midnight, M), summary({ internet: wanRow(day, plus(midnight, 1), 999, 500) }));
  assert.equal(db.prepare("select total_bytes from network_boundary_daily where scope = 'internet'").get().total_bytes, 500);
});

test("tail freshness is 15min for today, 2min for closed days, 2min head grace", t => {
  const db = makeDb(t);
  const monday = mskDay(2026, 12, 14);
  const tuesday = mskDay(2026, 12, 15);
  const nowIso = plus(tuesday, 12 * H);
  const now = new Date(nowIso);
  recordNetworkBoundary(db, plus(monday, 24 * H - 3 * M), summary({
    internet: wanRow(monday, plus(monday, 24 * H - 3 * M), 200, 100),
  }));
  recordNetworkBoundary(db, plus(nowIso, -16 * M), summary({
    internet: wanRow(tuesday, plus(nowIso, -16 * M), 100, 40),
  }));
  assert.equal(networkBoundary(db, "week", now).internet.status, "partial");
  recordNetworkBoundary(db, plus(nowIso, -15 * M), summary({
    internet: wanRow(tuesday, plus(nowIso, -15 * M), 150, 60),
  }));
  assert.equal(networkBoundary(db, "week", now).internet.status, "partial");
  recordNetworkBoundary(db, plus(monday, 24 * H - 2 * M), summary({
    internet: wanRow(monday, plus(monday, 24 * H - 2 * M), 300, 150),
  }));
  const b = networkBoundary(db, "week", now);
  assert.equal(b.days, 2);
  assert.equal(b.internet.status, "observed");
  assert.equal(b.internet.total_bytes, 450);
  recordNetworkBoundary(db, plus(nowIso, -15 * M), summary({
    local: row(plus(tuesday, 121000), plus(nowIso, -15 * M), 10),
  }));
  assert.equal(networkBoundary(db, "today", now).local.status, "partial");
});

test("same-endpoint refresh overwrites totals and older endpoints never regress", t => {
  const db = makeDb(t);
  const day = mskDay(2026, 12, 20);
  const end = plus(day, 10 * H);
  recordNetworkBoundary(db, end, summary({ internet: wanRow(day, end, 1000, 600), local: row(day, end, 20) }));
  recordNetworkBoundary(db, plus(end, 5 * M), summary({ internet: wanRow(day, end, 1200, 700), local: row(day, end, 25) }));
  recordNetworkBoundary(db, plus(end, 6 * M), summary({
    internet: wanRow(day, plus(end, -M), 9999, 5000),
    local: row(day, plus(end, -M), 999),
  }));
  const b = networkBoundary(db, "today", new Date(plus(day, 12 * H)));
  assert.equal(b.internet.total_bytes, 1200);
  assert.equal(b.internet.rx_bytes, 700);
  assert.equal(b.internet.tx_bytes, 500);
  assert.equal(b.internet.to, end);
  assert.equal(b.local.total_bytes, 25);
});

test("ingress comes only from the newest matching summary, never stale or corrupt metadata", t => {
  const db = makeDb(t);
  db.exec("create table snapshots (type text, collected_at text, payload_json text)");
  const insert = db.prepare("insert into snapshots (type, collected_at, payload_json) values ('traffic_summary', ?, ?)");
  const day = mskDay(2026, 12, 20);
  const end = plus(day, 11 * H);
  const now = new Date(plus(day, 12 * H));
  const valid = summary({ internet: wanRow(day, end, 1000, 600) });
  valid.totals = { unprofiled_home_reality_bytes: 40 };
  recordNetworkBoundary(db, end, valid);
  insert.run(end, JSON.stringify(valid));
  const stale = summary({ internet: row(day, end, 1000, { rx_bytes: 999, tx_bytes: 999 }) });
  stale.totals = { unprofiled_home_reality_bytes: 9999 };
  recordNetworkBoundary(db, end, stale);
  insert.run(plus(end, -5 * M), JSON.stringify(stale));
  const view = networkOverview(db, "today", now);
  assert.equal(view.internet.rx_bytes, 600);
  assert.equal(view.unprofiledIngressBytes, 40);
  assert.equal(networkOverview(db, "week", now).unprofiledIngressBytes, null);
  insert.run(plus(end, M), JSON.stringify(stale));
  assert.equal(networkOverview(db, "today", now).unprofiledIngressBytes, null);
  const corrupt = summary({ internet: row(day, plus(end, 5 * M), 1500, { rx_bytes: 1400, tx_bytes: 50 }) });
  corrupt.totals = { unprofiled_home_reality_bytes: 77 };
  recordNetworkBoundary(db, plus(end, 5 * M), corrupt);
  insert.run(plus(end, 5 * M), JSON.stringify(corrupt));
  const after = networkOverview(db, "today", now);
  assert.equal(after.internet.total_bytes, 1000);
  assert.equal(after.unprofiledIngressBytes, null);
});

test("week/month sum latest per-day totals across days with repeated updates", t => {
  const db = makeDb(t);
  const d18 = mskDay(2026, 12, 18);
  const d19 = mskDay(2026, 12, 19);
  const d20 = mskDay(2026, 12, 20);
  const now = new Date(plus(d20, 12 * H));
  recordNetworkBoundary(db, plus(d18, 12 * H), summary({ internet: wanRow(d18, plus(d18, 12 * H), 100, 60) }));
  recordNetworkBoundary(db, plus(d18, 24 * H - 2 * M), summary({
    internet: wanRow(d18, plus(d18, 24 * H - 2 * M), 300, 180),
    local: row(d18, plus(d18, 24 * H - 2 * M), 7),
  }));
  recordNetworkBoundary(db, plus(d19, 10 * H), summary({ internet: wanRow(d19, plus(d19, 10 * H), 50, 25) }));
  recordNetworkBoundary(db, plus(d19, 24 * H - M), summary({
    internet: wanRow(d19, plus(d19, 24 * H - M), 200, 100),
    local: row(d19, plus(d19, 24 * H - M), 3),
  }));
  recordNetworkBoundary(db, plus(d20, 11 * H + 50 * M), summary({
    internet: wanRow(d20, plus(d20, 11 * H + 50 * M), 500, 250),
  }));
  recordNetworkBoundary(db, plus(d18, 13 * H), summary({ internet: wanRow(d18, plus(d18, 13 * H), 9999, 5000) }));
  const week = networkBoundary(db, "week", now);
  assert.equal(week.days, 7);
  assert.equal(week.internet.status, "partial");
  assert.equal(week.internet.total_bytes, 1000);
  assert.equal(week.internet.rx_bytes, 530);
  assert.equal(week.internet.tx_bytes, 470);
  assert.equal(week.internet.from, d18);
  assert.equal(week.internet.to, plus(d20, 11 * H + 50 * M));
  assert.equal(week.local.total_bytes, 10);
  assert.equal(week.local.rx_bytes, null);
  const month = networkBoundary(db, "month", now);
  assert.equal(month.days, 20);
  assert.equal(month.internet.status, "partial");
  assert.equal(month.internet.total_bytes, 1000);
  const today = networkBoundary(db, "today", now);
  assert.equal(today.days, 1);
  assert.equal(today.internet.status, "observed");
  assert.equal(today.internet.total_bytes, 500);
  assert.equal(today.local.status, "unavailable");
});