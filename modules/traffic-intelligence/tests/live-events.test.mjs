import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { LIVE_CLASS_INDEXES, liveClassCount, liveClassificationFields, liveClassPageIds, liveServicePreviewIds } from "../lib/accounting/live-events.mjs";
import { trafficClassFor, trafficClasses } from "../lib/accounting/traffic-classification.mjs";

const from = "2026-01-10T21:00:00.000Z";
const to = "2026-01-11T21:00:00.000Z";
const today = "where occurred_at >= ? and occurred_at < ?";
const background = "ocsp.apple.com";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const table of ["events", "route_decisions"]) {
    db.exec(`create table ${table} (
      id integer primary key, occurred_at text, client text, client_ip text,
      channel text, destination text, dns_qname text, destination_ip text,
      ${table === "events" ? "summary text," : ""}
      source_log text, route text, confidence text, evidence_json text);
      create index idx_${table}_occurred on ${table}(occurred_at desc);`);
    const insert = db.prepare(`insert into ${table} (occurred_at, client, client_ip,
      channel, destination, dns_qname, destination_ip, source_log, route, confidence, evidence_json)
      values(?, 'fixture', '192.0.2.1', 'LAN', ?, ?, '198.51.100.1', null, ?, 'estimated', zeroblob(8192))`);
    insert.run("2026-01-10T20:59:59.999Z", background, "", "Direct");
    insert.run(from, background, "icloud.com", "Direct");
    insert.run(from, background, "icloud.com", "Direct");
    insert.run(from, "", background, "VPS");
    insert.run(from, null, "", "Direct");
    insert.run(from, "icloud.com", background, "VPS");
    insert.run(to, background, "", "VPS");
  }
  db.prepare("update events set summary=? where destination is null").run(background);
  return db;
}

test("Live count keeps repeated events, tied route rows and the exact Moscow day", t => {
  const db = fixture(t);
  for (const ddl of ["", LIVE_CLASS_INDEXES, LIVE_CLASS_INDEXES]) {
    db.exec(ddl);
    const count = cls => liveClassCount(db, today, [from, to], cls);
    assert.equal(count("service_background"), 7);
    assert.equal(count("personal_cloud"), 2);
    assert.equal(count("unclassified"), 1);
    assert.equal(count("client"), 0);
    assert.equal(liveClassCount(db, "", [], "service_background"), 11);
  }
});

test("Live destination priority is shared with the event page", () => {
  const row = { kind: "event", destination: "first", dns_qname: "second", summary: "third", destination_ip: "fourth" };
  for (const [field, expected] of [["destination", "first"], ["dns_qname", "second"], ["summary", "third"], ["destination_ip", "fourth"]]) {
    const fields = liveClassificationFields(row);
    assert.equal(fields.destination, expected);
    assert.equal(fields.source_kind, "event");
    assert.equal(fields.source_log, "");
    row[field] = "";
  }
});

test("Live classified page IDs retain mixed-stream order and SQLite integer precision", t => {
  const db = fixture(t);
  const insert = db.prepare("insert into events (id, occurred_at, destination) values (9223372036854775807, ?, ?)");
  insert.setReadBigInts(true);
  insert.run(from, background);
  const page = (offset, pageSize) => liveClassPageIds(db, today, [from, to], "service_background", offset, pageSize);
  for (const ddl of ["", LIVE_CLASS_INDEXES]) {
    db.exec(ddl);
    assert.deepEqual(page(0, 3), { eventIds: ["9223372036854775807", "5", "4"], decisionIds: [] });
    assert.deepEqual(page(3, 3), { eventIds: ["3"], decisionIds: ["4", "3"] });
    assert.deepEqual(page(8, 3), { eventIds: [], decisionIds: [] });
  }
});

test("Live preview keeps page order, detects a next row and never counts the whole day", t => {
  const db = fixture(t);
  const reader = { prepare(sql) {
    assert.doesNotMatch(sql, /count\s*\(|group by|evidence_json/i);
    return db.prepare(sql);
  } };
  for (const ddl of ["", LIVE_CLASS_INDEXES]) {
    db.exec(ddl);
    for (const size of [1, 3, 6, 7, 8]) {
      const { total, hasMore, ...ids } = liveServicePreviewIds(reader, today, [from, to], size);
      assert.deepEqual(ids, liveClassPageIds(db, today, [from, to], "service_background", 0, size));
      assert.equal(hasMore, size < 7);
      assert.equal(total, size < 7 ? null : 7);
    }
    for (const route of ["Direct", "VPS", "absent"]) {
      const sql = today + " and route = ?";
      const args = [from, to, route];
      const result = liveServicePreviewIds(reader, sql, args, 10);
      assert.equal(result.total, liveClassCount(db, sql, args, "service_background"));
      assert.equal(result.hasMore, false);
    }
  }
});

test("A sparse Live preview reports an unknown total without skipping older matches", t => {
  const db = fixture(t);
  db.exec(LIVE_CLASS_INDEXES);
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 4096)
    insert into events(occurred_at, destination) select ?, 'icloud.com' from seq`).run("2026-01-11T00:01:00.000Z");
  const read = () => liveServicePreviewIds(db, today, [from, to], 2);
  assert.deepEqual(read(), { eventIds: [], decisionIds: [], total: null, hasMore: false });
  db.prepare("insert into events(occurred_at, destination) values(?, ?)").run("2026-01-11T02:00:00.000Z", background);
  const partial = read();
  assert.equal(partial.eventIds.length, 1);
  assert.equal(partial.total, null);
  assert.equal(partial.hasMore, false);
  assert.equal(liveClassCount(db, today, [from, to], "service_background"), 8);
});

test("Live index-only counts agree with row classification for bound filters and literal search", t => {
  const db = fixture(t);
  db.exec(LIVE_CLASS_INDEXES);
  const where = today + " and route = ? and channel = ? and confidence = ? and instr(lower(coalesce(dns_qname,'')), ?) > 0";
  for (const search of ["", "apple", "icloud", "%", "no-match"]) {
    const params = [from, to, "Direct", "LAN", "estimated", search];
    const records = ["events", "route_decisions"].flatMap(table =>
      db.prepare(`select *, '${table === "events" ? "event" : "route_decision"}' as kind from ${table} ${where}`).all(...params));
    const plans = [];
    const reader = { prepare(sql) {
      plans.push(...db.prepare("explain query plan " + sql).all(...params).map(row => row.detail));
      return db.prepare(sql);
    } };
    for (const cls of trafficClasses.filter(value => value !== "all")) {
      const expected = records.filter(row => trafficClassFor(liveClassificationFields(row)) === cls).length;
      assert.equal(liveClassCount(reader, where, params, cls), expected, cls);
    }
    for (const table of ["events", "route_decisions"]) {
      assert.ok(plans.some(plan => plan.includes(`SEARCH ${table} USING COVERING INDEX idx_${table}_live_class`)));
    }
  }
});
