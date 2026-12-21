import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureConsoleSchema, rebuildObservabilityReadModels } from "../scripts/lib/normalize.mjs";

test("read model source limits use timestamp indexes without sorting retained history", () => {
  const db = new Database(":memory:");
  try {
    ensureConsoleSchema(db);
    const seen = new Set();
    const queryDb = new Proxy(db, {
      get(target, key) {
        if (key === "prepare") return (sql) => {
          const match = sql.match(/from (normalized_flows|normalized_dns|normalized_devices) order by collected_at desc, rowid desc limit \?/);
          if (match) {
            seen.add(match[1]);
            const args = sql.includes("offset ?") ? [512, 512] : [5000];
            const plan = db.prepare("explain query plan " + sql).all(...args);
            assert.ok(plan.some(row => row.detail.includes(`USING INDEX idx_${match[1]}_recent`)), JSON.stringify(plan));
            assert.ok(plan.every(row => !row.detail.includes("TEMP B-TREE")), JSON.stringify(plan));
          }
          return target.prepare(sql);
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    rebuildObservabilityReadModels(queryDb);
    assert.deepEqual([...seen].sort(), ["normalized_devices", "normalized_dns", "normalized_flows"]);
  } finally {
    db.close();
  }
});

test("upgrading the writer retains a single fact identity index and bounds expiry reads", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  db.exec(`create index idx_normalized_flows_fact_identity on normalized_flows(json_extract(raw_json, '$.fact_id'))
    where snapshot_type='traffic_facts' and json_valid(raw_json)`);
  ensureConsoleSchema(db);
  ensureConsoleSchema(db);
  const indexes = db.pragma("index_list(normalized_flows)").map(i => i.name);
  assert.deepEqual(indexes.filter(name => name.startsWith("idx_normalized_flows_fact_id")), ["idx_normalized_flows_fact_id"]);
  for (const [table, predicate] of [
    ["traffic_facts", "snapshot_id = ?"], ["traffic_dns_links", "snapshot_id = ?"],
    ["traffic_dns_links", "collected_at < ?"], ["normalized_alerts", "snapshot_id = ?"],
    ["traffic_facts", "coalesce(nullif(event_ts_utc,''), collected_at) < ?"],
    ["normalized_flows", "coalesce(nullif(event_ts_utc,''), collected_at) < ?"],
    ["snapshots", "payload_json != '' and collected_at < ? limit 10"],
  ]) {
    const plan = db.prepare(`explain query plan select rowid from ${table} where ${predicate}`).all("fixture");
    assert.ok(plan.some(row => row.detail.includes(`SEARCH ${table} USING`)), JSON.stringify(plan));
  }
});

test("a timestamp tie across 512-row pages keeps each session exactly once", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const now = new Date(Date.now() - 60000).toISOString();
  const add = db.prepare(`insert into normalized_flows(snapshot_id,snapshot_type,collected_at,event_ts_utc,
    client,channel,destination,route,confidence,bytes,connections,traffic_class,direct_bytes,raw_json)
    values(1,'traffic_facts',?,?,'Fixture','Home Wi-Fi/LAN',?,'Direct','exact',1,1,'client',1,?)`);
  for (let i = 0; i < 1025; ++i) add.run(now, now, `host-${i}.invalid`, JSON.stringify({ fact_id: "f" + i }));
  const result = rebuildObservabilityReadModels(db);
  assert.equal(result.flowCount, 1025);
  assert.equal(db.prepare("select count(distinct destination) from flow_sessions").pluck().get(), 1025);
});
