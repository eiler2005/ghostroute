import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ensureConsoleSchema, normalizeSnapshot, rebuildObservabilityReadModels } from "../scripts/lib/normalize.mjs";

function isolatedDataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "console-sample-link-index-"));
  const previous = process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
    else process.env.GHOSTROUTE_CONSOLE_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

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

test("one catalog read serves the log and indexed DNS range including legacy offsets", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  isolatedDataDir(t);
  ensureConsoleSchema(db);
  const now = "2026-03-16T08:30:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const add = db.prepare(`insert into normalized_dns(snapshot_id,collected_at,event_ts_utc,event_ts,domain,count,raw_json)
    values(1,?,?,?,'query.invalid',1,'{}')`);
  add.run(now, "2026-03-16T08:10:00.000Z", "");
  add.run(now, "2026-03-16T11:10:00+03:00", "");
  add.run(now, "", "2026-03-16T08:10:00Z");
  add.run(now, "", "2026-02-15T08:10:00Z");
  for (const kind of ["blocked", "managed"]) db.prepare(`insert into normalized_catalog(
    snapshot_id,collected_at,domain,entry_type,raw_json) values(1,?,'query.invalid',?,'{}')`).run(now, kind);
  const prepare = db.prepare.bind(db);
  let catalogReads = 0, versionReads = 0;
  const plans = [];
  db.prepare = sql => {
    if (/from normalized_catalog order by/.test(sql)) catalogReads++;
    if (/from snapshots order by id/.test(sql)) versionReads++;
    if (/as aggregate_time from normalized_dns/.test(sql)) {
      plans.push(...prepare("explain query plan " + sql).all(now, now, now, now).map(row => row.detail));
    }
    return prepare(sql);
  };
  rebuildObservabilityReadModels(db);
  assert.equal(catalogReads, 1);
  assert.equal(versionReads, 1);
  assert.equal(plans.filter(line => line.includes("idx_normalized_dns_utc")).length, 2, plans.join("\n"));
  assert.equal(db.prepare("select count(*) from dns_query_log where catalog_status='managed'").pluck().get(), 4);
  assert.deepEqual(db.prepare("select catalog_status, query_count from dns_log_5min").all(),
    [{ catalog_status: "managed", query_count: 3 }]);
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

test("replacing a sample DNS link searches by its full identity without a sort", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  isolatedDataDir(t);
  ensureConsoleSchema(db);
  db.exec("drop index if exists idx_traffic_dns_links_client_dest_id");

  const prepare = db.prepare.bind(db);
  let sampleLinkSql;
  db.prepare = sql => {
    if (/select l\.rowid from traffic_facts f join traffic_dns_links l/.test(sql)) sampleLinkSql = sql;
    return prepare(sql);
  };
  normalizeSnapshot(db, 1, "traffic_facts", "2026-01-01T00:00:00.000Z", {});
  assert.ok(sampleLinkSql, "sample link replacement must be prepared by the writer");
  const plan = offset => prepare(`explain query plan ${sampleLinkSql}`).all("fixture-fact", offset).map(row => row.detail);
  const before = plan(0);
  assert.ok(before.some(row => /USING INDEX idx_traffic_dns_links_client_dest\b/.test(row)), before.join("\n"));
  assert.ok(before.some(row => /TEMP B-TREE/.test(row)), before.join("\n"));

  db.exec("alter table traffic_dns_links drop column id");
  ensureConsoleSchema(db);
  for (const offset of [0, 1]) {
    const after = plan(offset);
    assert.ok(after.some(row => /USING COVERING INDEX idx_traffic_dns_links_client_dest_id \(client_ip=\? AND destination_ip=\? AND id=\?\)/.test(row)), after.join("\n"));
    assert.ok(after.every(row => !/TEMP B-TREE/.test(row)), after.join("\n"));
  }
  assert.ok(db.pragma("index_list(traffic_dns_links)").some(row => row.name === "idx_traffic_dns_links_client_dest"));
});

test("the server initializer adds the sample-link index after migrating the legacy columns", async t => {
  let serverDb;
  t.after(() => serverDb?.close());
  const dir = isolatedDataDir(t);
  const legacyDb = new Database(join(dir, "ghostroute.db"));
  try {
    ensureConsoleSchema(legacyDb);
    legacyDb.exec(`drop index idx_traffic_dns_links_client_dest_id;
      alter table traffic_dns_links drop column id;`);
  } finally {
    legacyDb.close();
  }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
    },
  });
  try {
    const { getDb } = await import("../src/lib/server/store.ts");
    serverDb = getDb();
  } finally {
    hooks.deregister();
  }
  const fields = serverDb.pragma("index_info(idx_traffic_dns_links_client_dest_id)").map(row => row.name);
  assert.deepEqual(fields, ["client_ip", "destination_ip", "id", "collected_at"]);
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
