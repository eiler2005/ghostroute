import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema } from "../scripts/lib/normalize.mjs";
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
