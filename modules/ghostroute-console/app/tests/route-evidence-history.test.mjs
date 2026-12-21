import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { rebuildClientTrafficLaneReadModels } from "../../../traffic-intelligence/lib/accounting/client-traffic-lanes.mjs";
import {
  ensureConsoleSchema, normalizeSnapshot, rebuildPreparedWindows, repairAggregateRange,
} from "../scripts/lib/normalize.mjs";

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  return db;
}

function addFact(db, id, at, bytes, route = {}) {
  normalizeSnapshot(db, id, "traffic_facts", at, { traffic_facts: [{
    fact_id: String(id),
    client_key: "fixture",
    client_label: "Fixture",
    channel: "Home Wi-Fi/LAN",
    destination: "example.invalid",
    event_ts_utc: at,
    bytes,
    unknown_bytes: bytes,
    route: "Unknown",
    intended_route: "VPS",
    route_verification: "intent_only",
    ...route,
  }] });
}

function evidence(db, layer) {
  return db.prepare(`
    select bucket_key, route_evidence, bytes, via_vps_bytes, direct_bytes, unknown_bytes, flows,
           first_seen_utc, last_seen_utc
      from client_route_evidence_defects
     where bucket_granularity = ? and client_key = 'fixture'
     order by bucket_key, route_evidence
  `).all(layer);
}

function expected(bucket_key, bytes, first_seen_utc, last_seen_utc = first_seen_utc, flows = 1) {
  return { bucket_key, route_evidence: "intent_only_vps", bytes, via_vps_bytes: 0,
    direct_bytes: 0, unknown_bytes: bytes, flows, first_seen_utc, last_seen_utc };
}

test("the first publication after MSK midnight keeps earlier route evidence in the week and month", t => {
  const db = fixture(t);
  const yesterday = "2026-12-15T20:55:00.000Z";
  const today = "2026-12-15T21:05:00.000Z";
  addFact(db, 1, yesterday, 42);
  rebuildPreparedWindows(db, "2026-12-15T20:59:00.000Z");
  db.exec("delete from normalized_flows");
  addFact(db, 2, today, 15);
  rebuildPreparedWindows(db, "2026-12-15T21:10:00.000Z");

  assert.deepEqual(evidence(db, "day"), [
    expected("2026-12-15", 42, yesterday), expected("2026-12-16", 15, today),
  ]);
  assert.deepEqual(evidence(db, "week"), [expected("2026-12-14", 57, yesterday, today, 2)]);
  assert.deepEqual(evidence(db, "month"), [expected("2026-12", 57, yesterday, today, 2)]);
});

test("bounded repair replaces a route group while preserving other five-minute buckets in the hour and day", t => {
  const db = fixture(t);
  const before = "2026-12-15T09:05:00.000Z";
  const changed = "2026-12-15T09:10:00.000Z";
  const after = "2026-12-15T10:05:00.000Z";
  addFact(db, 1, before, 42);
  addFact(db, 2, changed, 15);
  addFact(db, 3, after, 3);
  rebuildPreparedWindows(db, "2026-12-15T10:10:00.000Z");
  db.exec("delete from normalized_flows");
  addFact(db, 4, changed, 9, { unknown_bytes: 0, direct_bytes: 9, route: "Direct",
    intended_route: "Direct", route_verification: "proven" });
  const bounds = { fromUtc: changed, toUtc: "2026-12-15T09:15:00.000Z" };
  for (let replay = 0; replay < 2; replay++) {
    assert.equal(repairAggregateRange(db, bounds).repaired, true);
    for (const [layer, key] of Object.entries({
      hour: "2026-12-15T12", day: "2026-12-15", week: "2026-12-14", month: "2026-12",
    })) {
      const coarse = layer !== "hour";
      assert.deepEqual(evidence(db, layer), [
        expected(key, coarse ? 45 : 42, before, coarse ? after : before, coarse ? 2 : 1),
        { ...expected(key, 9, changed), route_evidence: "proven", direct_bytes: 9, unknown_bytes: 0 },
        ...(coarse ? [] : [expected("2026-12-15T13", 3, after)]),
      ]);
    }
  }
});

test("weeks and months roll up distinct MSK calendar ranges", t => {
  const db = fixture(t);
  const first = "2026-11-30T20:55:00.000Z";
  const second = "2026-11-30T21:05:00.000Z";
  const third = "2026-12-06T21:05:00.000Z";
  for (const [index, at] of [first, second, third].entries()) {
    db.exec("delete from normalized_flows");
    addFact(db, index + 1, at, index + 1);
    rebuildPreparedWindows(db, new Date(Date.parse(at) + 60000).toISOString());
  }
  assert.deepEqual(evidence(db, "week"), [
    expected("2026-11-30", 3, first, second, 2), expected("2026-12-07", 3, third),
  ]);
  assert.deepEqual(evidence(db, "month"), [
    expected("2026-11", 1, first), expected("2026-12", 5, second, third, 2),
  ]);
});

test("replaying an empty fine bucket clears that contribution without dropping parent-only history", t => {
  const db = fixture(t);
  const retained = "2026-12-15T20:55:00.000Z";
  const removed = "2026-12-15T21:05:00.000Z";
  addFact(db, 1, retained, 42, { intended_route: "Direct" });
  addFact(db, 2, removed, 15);
  rebuildPreparedWindows(db, "2026-12-15T21:10:00.000Z");
  db.prepare(`delete from client_route_evidence_defects
    where bucket_granularity in ('5min', 'hour', 'day') and first_seen_utc = ?`).run(retained);

  rebuildClientTrafficLaneReadModels(db, {
    dirtyStartUtc: removed, dirtyEndUtc: "2026-12-15T21:10:00.000Z", facts: [],
  });
  for (const layer of ["5min", "hour", "day"]) assert.deepEqual(evidence(db, layer), []);
  assert.deepEqual(evidence(db, "week"), [
    { ...expected("2026-12-14", 42, retained), route_evidence: "intent_only_direct" },
  ]);
  assert.deepEqual(evidence(db, "month"), [
    { ...expected("2026-12", 42, retained), route_evidence: "intent_only_direct" },
  ]);
});

test("a retained parent group accepts and revises new contributions after its older children expire", t => {
  const db = fixture(t);
  const retained = "2026-12-15T20:55:00.000Z";
  const from = "2026-12-15T21:05:00.000Z";
  const corrected = "2026-12-15T21:06:00.000Z";
  const to = "2026-12-15T21:10:00.000Z";
  addFact(db, 1, retained, 42);
  rebuildPreparedWindows(db, "2026-12-15T20:59:00.000Z");
  db.exec(`delete from normalized_flows;
    delete from client_route_evidence_defects where bucket_granularity in ('5min', 'hour', 'day')`);

  let id = 1;
  function replay(at, bytes) {
    db.exec("delete from normalized_flows");
    if (bytes) {
      addFact(db, ++id, at, bytes);
      assert.equal(repairAggregateRange(db, { fromUtc: from, toUtc: to }).repaired, true);
    } else {
      rebuildClientTrafficLaneReadModels(db, { dirtyStartUtc: from, dirtyEndUtc: to, facts: [] });
    }
    for (const [layer, key] of [["week", "2026-12-14"], ["month", "2026-12"]]) {
      assert.deepEqual(evidence(db, layer), [
        expected(key, 42 + bytes, retained, bytes ? at : retained, bytes ? 2 : 1),
      ]);
    }
  }

  replay(from, 15);
  replay(from, 15);
  replay(corrected, 15);
  replay(corrected, 9);
  replay(corrected, 9);
  replay(corrected, 0);
  replay(corrected, 0);
});
