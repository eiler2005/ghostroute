import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema, insertNormalizedSnapshot } from "../scripts/lib/normalize.mjs";
import { rebuildPreparedWindows } from "../../../traffic-intelligence/lib/accounting/ledger.mjs";

// Exercise the application-owned writer against the real Traffic Intelligence
// transaction. Catch unbounded reads without a platform-dependent RSS budget.
test("writer streams destination layers and preserves every publication on replay", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const now = "2026-02-11T12:23:00.000Z";
  const { lastInsertRowid } = db.prepare(`insert into snapshots(type,collected_at,source,path,payload_json)
    values('traffic_facts',?,'test','test','{}')`).run(now);
  const insert = db.prepare(`insert into normalized_flows(snapshot_id,snapshot_type,collected_at,event_ts_utc,
    client,channel,destination,route,confidence,bytes,connections,traffic_class,direct_bytes,raw_json)
    values(?,'traffic_facts',?,?,'Fixture','Home Wi-Fi/LAN',?,'Direct','exact',?,2,'client',?,?)`);
  for (let i = 0; i <= 256; i++) {
    // The final row replaces the first and must survive the second publication.
    const n = i % 256;
    const event = new Date(Date.parse(now) - (1 + n % 61) * 300000).toISOString();
    insert.run(lastInsertRowid, now, event, `host-${n}.invalid`, i + 1, i + 1,
      JSON.stringify({ fact_id: `test-${n}`, measurement_role: "volume", pad: "x".repeat(1600) }));
  }
  const prepare = db.prepare.bind(db);
  const scans = new Set();
  t.mock.method(db, "prepare", sql => {
    const stmt = prepare(sql);
    const match = /from (client_destination_traffic_\w+) d\s+left join destination_enrichment/i.exec(sql)
      || /select \* from (client_destination_traffic_\w+)\s+where/i.exec(sql);
    if (match) {
      const cursor = stmt.iterate.bind(stmt);
      stmt.iterate = (...args) => {
        scans.add(match[1]);
        return cursor(...args);
      };
      stmt.all = () => assert.fail(`bulk destination read from ${match[1]}`);
    }
    return stmt;
  });
  const publish = db.transaction(() => rebuildPreparedWindows(db, now));
  const read = () => prepare("select kind,window,traffic_class,payload_json from traffic_window_snapshots order by 1,2,3").all();
  assert.equal(publish().factCount, 256);
  const first = read();
  assert.ok(first.length >= 45);
  const counts = prepare("select json_extract(detail_json, '$.fact_count') as n from aggregate_state where n is not null").all();
  assert.ok(counts.length > 0);
  assert.ok(counts.every(row => row.n === 256), "writer metadata must keep the original deduplicated fact count");
  assert.equal(scans.size, 5);
  for (const table of ["client_traffic_5min", "client_destination_traffic_daily", "client_destination_by_lane"]) {
    const where = table.endsWith("_lane") ? "where bucket_granularity='day'" : "";
    assert.equal(prepare(`select sum(bytes) as n from ${table} ${where}`).get().n, 256 * 257 / 2 + 256);
  }
  assert.equal(publish().factCount, 256);
  assert.deepEqual(read(), first);
});

const now = "2026-03-16T13:00:00.000Z";
const early = "2026-03-16T02:05:00.000Z";
const late = "2026-03-16T12:15:00.000Z";
const sample = { fact_id: "one", client_key: "fixture", client_label: "Fixture", channel: "Home Wi-Fi/LAN",
  traffic_class: "client", event_ts_utc: early, evidence_level: "flow_sample", measurement_role: "volume",
  destination: "source.invalid", route: "Unknown", bytes: 42, unknown_bytes: 42, connections: 1 };
const later = { ...sample, fact_id: "two", event_ts_utc: late, bytes: 15, unknown_bytes: 15 };

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const ingest = (facts, collectedAt = now) => insertNormalizedSnapshot(db, {
    type: "traffic_facts", collectedAt, command: "fixture", file: "fixture",
    payload: { schema_version: 3, traffic_facts: facts },
  });
  const publish = (at = now) => rebuildPreparedWindows(db, at);
  const read = () => db.prepare("select kind,window,traffic_class,payload_json from traffic_window_snapshots order by 1,2,3").all();
  const total = () => db.prepare("select sum(bytes) from client_traffic_5min").pluck().get();
  const compare = (at = now) => {
    const actual = read();
    assert.equal(actual.filter(row => row.kind !== "dns_counts").length, 45);
    assert.equal(actual.filter(row => row.kind === "dns_counts").length, 3);
    const rebuilt = rebuildPreparedWindows(db, at, { incremental: false });
    assert.equal(rebuilt.reusedBuckets, 0);
    assert.deepEqual(read(), actual);
  };
  return { db, ingest, publish, read, total, compare };
}

test("reference-only changes preserve the bucket while refreshing raw evidence", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  const withLine = line => ({ ...sample, evidence_json: { sample: { raw_refs: [{ line }] } } });
  ingest([withLine(1), later]);
  assert.equal(publish().reusedBuckets, 0);
  const time = "2026-03-16T13:30:00.000Z";
  const id = ingest([withLine(900)], time);
  assert.equal(publish(time).reusedBuckets, 2);
  assert.equal(total(), 57);
  const proof = db.prepare("select snapshot_id, evidence_json from traffic_facts where fact_id='one'").get();
  assert.equal(proof.snapshot_id, id);
  assert.equal(JSON.parse(proof.evidence_json).evidence_json.sample.raw_refs[0].line, 900);
  assert.equal(db.prepare("select distinct updated_at_utc from client_traffic_5min").pluck().get(), now);
  compare(time);
});

test("late route and application corrections outside the rolling horizon keep the byte total", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  const direct = { ...sample, route: "Direct", direct_bytes: 42, unknown_bytes: 0 };
  ingest([direct]);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(db.prepare("select sum(direct_bytes) from client_traffic_5min").pluck().get(), 42);
  ingest([{ ...direct, dns_status: "approximate_ts", dns_link_confidence: "medium", dns_qname: "service.invalid" }]);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 57);
  assert.equal(db.prepare("select count(*) from client_destination_traffic_5min where app_evidence_json like '%dns_linked%'").pluck().get(), 1);
  compare();
});

for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
  test(`replay detects corruption and missing rows in ${table}`, t => {
    const { db, ingest, publish, total, compare } = fixture(t);
    ingest([sample, later]);
    publish();
    for (const action of ["update " + table + " set bytes=100", "delete from " + table]) {
      db.prepare(action + " where bucket_start_utc=?").run(early);
      assert.equal(publish().reusedBuckets, 1);
      assert.equal(db.prepare(`select sum(bytes) from ${table}`).pluck().get(), 57);
      assert.equal(total(), 57);
    }
    compare();
  });
}

test("failed publication restores both the previous replay marker and data", t => {
  const { db, ingest, publish, total, read, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  const before = read();
  const marker = db.prepare("select detail_json from aggregate_state where model='client_traffic_inputs'").pluck();
  const state = marker.get();
  ingest([{ ...later, bytes: 21, unknown_bytes: 21 }]);
  db.exec("create trigger fail_publish before insert on traffic_window_snapshots begin select raise(abort,'fixture failure'); end");
  assert.throws(() => publish(), /fixture failure/);
  assert.equal(marker.get(), state);
  assert.equal(total(), 57);
  assert.deepEqual(read(), before);
  db.exec("drop trigger fail_publish");
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 63);
  compare();
});

test("replay invalidates a flow covered by a late counter and drops a disappeared bucket", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  ingest([{ ...later, fact_id: "counter", destination_kind: "unattributed_counter", destination: "",
    evidence_level: "counter", event_ts_utc: "2026-03-16T12:30:00.000Z", bytes: 50, unknown_bytes: 50,
    interval_start_utc: "2026-03-16T12:00:00.000Z", interval_end_utc: "2026-03-16T12:30:00.000Z" }]);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 92);
  assert.equal(db.prepare("select sum(bytes) from client_destination_traffic_5min").pluck().get(), 57);
  assert.equal(db.prepare("select sum(bytes) from client_traffic_by_lane where traffic_lane='all' and bucket_granularity='5min'").pluck().get(), 92);
  db.prepare("delete from normalized_flows where event_ts_utc=?").run(late);
  publish();
  assert.equal(db.prepare("select sum(bytes) from client_destination_traffic_5min").pluck().get(), 42);
  compare();
});

test("the new Moscow day keeps prior traffic history and starts a fresh marker", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  const next = "2026-03-16T21:06:00.000Z";
  ingest([{ ...later, fact_id: "next", event_ts_utc: "2026-03-16T21:01:00.000Z" }], next);
  assert.equal(publish(next).reusedBuckets, 0);
  assert.equal(total(), 72);
  assert.equal(db.prepare("select count(*) from client_traffic_daily").pluck().get(), 2);
  compare(next);
});

test("the number of prepared writes stays bounded as a v3 report grows", t => {
  const { db, ingest } = fixture(t);
  const prepare = db.prepare.bind(db);
  const writes = new Map();
  t.mock.method(db, "prepare", sql => {
    const table = /insert (?:or (?:ignore|replace) )?into (events|destination_enrichment|decision_candidates)\(/i.exec(sql)?.[1];
    if (table) writes.set(table, (writes.get(table) || 0) + 1);
    return prepare(sql);
  });
  const rows = Array.from({ length: 600 }, (_, i) => ({
    ...sample, fact_id: "id-" + i, destination: `test-${i}.invalid`, bytes: i + 1, unknown_bytes: i + 1,
  }));
  ingest(rows);
  assert.equal(writes.get("events"), 1);
  assert.equal(writes.get("destination_enrichment"), 1);
  assert.equal(writes.get("decision_candidates"), 1);
  for (const table of ["events", "destination_enrichment", "decision_candidates"]) {
    assert.equal(prepare(`select count(*) from ${table}`).pluck().get(), rows.length);
  }
  assert.equal(prepare("select count(distinct client_key) from traffic_facts").pluck().get(), 1);
});

test("removing the last early sample clears its prior contribution", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  db.prepare("delete from normalized_flows where event_ts_utc=?").run(early);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 15);
  compare();
});

test("a legacy connection share remains until an independent counter supersedes it", t => {
  const { ingest, publish, total, compare } = fixture(t);
  ingest([{ ...sample, allocation_basis: "home_reality_connection_share", sample_id: "part" }]);
  publish();
  assert.equal(total(), 42);
  ingest([{ ...later, destination_kind: "unattributed_counter", sample_id: "part" }]);
  publish();
  assert.equal(total(), 15);
  compare();
});

test("an exception during projection closes the cursor and allows the next collection", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  const prepare = db.prepare.bind(db);
  const mock = t.mock.method(db, "prepare", sql => {
    const stmt = prepare(sql);
    if (/select rowid, \*, case .* as aggregate_time\s+from normalized_flows/i.test(sql)) {
      const read = stmt.iterate.bind(stmt);
      stmt.iterate = function* (...args) {
        for (const row of read(...args)) {
          Object.defineProperty(row, "raw_json", { get() { throw new Error("projection fixture"); } });
          yield row;
        }
      };
    }
    return stmt;
  });
  assert.throws(() => publish(), /projection fixture/);
  assert.equal(db.inTransaction, false);
  mock.mock.restore();
  ingest([{ ...later, bytes: 19, unknown_bytes: 19 }]);
  publish();
  assert.equal(total(), 61);
  compare();
});
