import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ensureConsoleSchema, pruneOperationalTables, rebuildPreparedWindows } from "../scripts/lib/normalize.mjs";
import { pruneSnapshotFiles, pruneSnapshotMetadata, pruneSnapshotPayloads } from "../scripts/lib/snapshot-retention.mjs";

test("six-hour raw archive keeps latest source payloads and normalized/aggregate history", () => {
  const db = new Database(":memory:");
  try {
    ensureConsoleSchema(db);
    const now = "2026-11-20T12:00:00.000Z";
    const insert = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'fixture','','{\"fixture\":true}')");
    for (const type of ["traffic_evidence", "traffic_facts", "router_rollups", "health", "domains"]) {
      insert.run(type, "2026-11-20T05:59:59.999Z");
      insert.run(type, "2026-11-20T06:00:00.000Z");
      insert.run(type, "2026-11-20T07:00:00.000Z");
    }
    // Latest means source time, even when a delayed old snapshot was inserted later.
    insert.run("health", "2026-11-01T00:00:00.000Z");
    insert.run("leaks", "2026-11-01T00:00:00.000Z");
    insert.run("traffic_summary", "2026-11-20T01:00:00.000Z");
    insert.run("traffic_summary", "2026-11-20T07:00:00.000Z");
    db.prepare("insert into client_traffic_daily(day_msk_key,day_start_utc,client_key,updated_at_utc) values('fixture','2026-11-01T00:00:00.000Z','fixture',?)").run(now);
    assert.equal(pruneSnapshotPayloads(db, now), 6);
    assert.equal(db.prepare("select count(*) as n from snapshots where payload_json='' and collected_at >= '2026-11-20T06:00:00.000Z'").get().n, 0);
    assert.notEqual(db.prepare("select payload_json from snapshots where type='leaks'").get().payload_json, "");
    assert.equal(db.prepare("select count(*) as n from snapshots where type='traffic_summary' and payload_json!=''").get().n, 2);
    assert.equal(db.prepare("select count(*) as n from client_traffic_daily").get().n, 1);
    assert.equal(pruneSnapshotPayloads(db, now), 0);
    assert.equal(pruneSnapshotMetadata(db, "2026-11-13T12:00:00.000Z"), 1);
    assert.equal(db.prepare("select count(*) as n from snapshots where type='leaks'").get().n, 1);
  } finally { db.close(); }
});

test("payload cleanup advances through multiple batches without skipping late or same-time snapshots", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const now = "2026-11-20T12:00:00.000Z";
  const add = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('health',?,'fixture','',?)");
  add.run(now, "{}");
  for (let i = 0; i < 23; ++i) {
    add.run("2026-11-20T05:00:00.000Z", "");
    add.run(i % 2 ? "2026-11-20T05:00:00.000Z" : "2026-11-19T05:00:00.000Z", '{"value":"тест"}');
  }
  assert.equal(pruneSnapshotPayloads(db, now), 23);
  assert.equal(pruneSnapshotPayloads(db, now), 0);
  assert.deepEqual(db.prepare("select collected_at from snapshots where payload_json != ''").pluck().all(), [now]);
});

test("file archive prunes old JSON duplicates but retains boundary files and cold sources", () => {
  const db = new Database(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-retention-"));
  try {
    ensureConsoleSchema(db);
    const now = "2026-11-20T12:00:00.000Z";
    for (const [name, at] of [["old.json", "2026-11-19T00:00:00Z"], ["latest.json", "2026-11-19T00:00:00Z"], ["boundary.json", "2026-11-20T06:00:00Z"], ["operator.txt", "2026-11-19T00:00:00Z"]]) {
      fs.writeFileSync(path.join(dir, name), "{}");
      fs.utimesSync(path.join(dir, name), new Date(at), new Date(at));
    }
    db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('health','2026-11-19T00:00:00Z','fixture',?,'{}')").run(path.join(dir, "latest.json"));
    assert.equal(pruneSnapshotFiles(db, dir, now), 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["boundary.json", "latest.json", "operator.txt"]);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("compact retention rolls duplicate evidence files while keeping the latest, the boundary and SQLite history", t => {
  const db = new Database(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "traffic-archive-"));
  const prev = process.env.GHOSTROUTE_TRAFFIC_RETENTION_DAYS;
  t.after(() => {
    if (prev === undefined) delete process.env.GHOSTROUTE_TRAFFIC_RETENTION_DAYS;
    else process.env.GHOSTROUTE_TRAFFIC_RETENTION_DAYS = prev;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureConsoleSchema(db);
  const now = "2026-11-20T12:00:00.000Z";
  const insert = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'test',?,'{\"ok\":true}')");
  function write(type, at, name, publish = true) {
    const file = path.join(dir, type + "-" + name + ".json");
    fs.writeFileSync(file, '{"ok":true}');
    fs.utimesSync(file, new Date(at), new Date(at));
    if (publish) insert.run(type, at, file);
    return file;
  }
  const old = "2026-11-20T09:59:59.000Z";
  const duplicate = write("traffic_facts", old, "duplicate");
  const boundary = write("traffic_facts", "2026-11-20T10:00:00.000Z", "boundary");
  const latest = write("traffic_facts", now, "latest");
  const evidence = write("traffic_evidence", old, "last");
  const other = write("health", old, "prior");
  const orphan = write("traffic_facts", old, "unknown", false);
  write("health", now, "latest");
  delete process.env.GHOSTROUTE_TRAFFIC_RETENTION_DAYS;
  assert.equal(pruneSnapshotFiles(db, dir, now), 0);
  process.env.GHOSTROUTE_TRAFFIC_RETENTION_DAYS = "14";
  assert.equal(pruneSnapshotFiles(db, dir, now, "traffic_summary"), 0);
  fs.renameSync(latest, latest + ".tmp");
  assert.equal(pruneSnapshotFiles(db, dir, now), 0);
  assert.ok(fs.existsSync(duplicate));
  fs.renameSync(latest + ".tmp", latest);
  assert.equal(pruneSnapshotFiles(db, dir, now), 1);
  assert.ok(!fs.existsSync(duplicate));
  assert.ok([boundary, latest, evidence, other, orphan].every(file => fs.existsSync(file)));
  assert.equal(pruneSnapshotFiles(db, dir, now), 0);
  assert.equal(pruneSnapshotPayloads(db, now), 0);
  assert.equal(db.prepare("select count(*) n from snapshots where payload_json != '{}'").get().n, 6);
});

test("snapshot expiry uses date ranges for all four sources and keeps the latest and boundary", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const env = { GHOSTROUTE_RAW_RETENTION_DAYS: "7", GHOSTROUTE_TRAFFIC_RETENTION_DAYS: "90" };
  for (const [key, value] of Object.entries(env)) {
    const saved = process.env[key];
    t.after(() => { if (saved == null) delete process.env[key]; else process.env[key] = saved; });
    process.env[key] = value;
  }
  ensureConsoleSchema(db);
  const now = "2026-11-20T12:00:00.000Z";
  const boundary = "2026-11-13T12:00:00.000Z";
  const old = "2026-11-13T11:59:59.999Z";
  const snapshot = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('traffic_facts',?,'test','','{}')");
  const clients = db.prepare("insert into traffic_clients(snapshot_id,collected_at,client_key) values(?,?,?)");
  for (let id = 1; id <= 7; id++) {
    assert.equal(snapshot.run(now).lastInsertRowid, id);
    clients.run(id, now, "fresh");
  }
  const flow = db.prepare("insert into normalized_flows(snapshot_id,snapshot_type,collected_at,raw_json) values(?,?,?,'{}')");
  flow.run(1, "traffic_facts", old);
  flow.run(1, "traffic_facts", old);
  clients.run(1, old, "duplicate");
  flow.run(5, "other", old);
  db.prepare("insert into traffic_facts(fact_id,snapshot_id,collected_at) values('f',2,?)").run(old);
  clients.run(3, old, "old");
  db.prepare("insert into traffic_dns_links(snapshot_id,collected_at) values(4,?)").run(old);
  clients.run(6, boundary, "boundary");
  clients.run(7, old, "latest");

  const plans = new Map();
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    const match = /select (?:distinct )?snapshot_id\b.*?from (\w+) where.*?snapshot_id != \? and collected_at < \?/is.exec(sql);
    if (match) plans.set(match[1], prepare("explain query plan " + sql).all(7, boundary));
    return prepare(sql);
  };
  assert.equal(pruneOperationalTables(db, now).superseded_traffic_fact_snapshots, 4);
  assert.deepEqual(prepare("select id from snapshots order by id").pluck().all(), [5, 6, 7]);
  assert.deepEqual(prepare("select snapshot_id from traffic_clients where client_key='fresh' order by 1").pluck().all(), [5, 6, 7]);
  for (const table of ["normalized_flows", "traffic_facts", "traffic_clients", "traffic_dns_links"]) {
    const detail = plans.get(table)?.map(row => row.detail).join(" ") ?? "";
    assert.ok(detail.includes("SEARCH " + table) && detail.includes("collected_at<?"), table + " " + detail);
    assert.doesNotMatch(detail, /SCAN |TEMP B-TREE/);
  }
});

test("operational pruning bounds old catalog and health rows while keeping each latest source", () => {
  const db = new Database(":memory:");
  try {
    ensureConsoleSchema(db);
    const now = "2026-11-20T12:00:00.000Z", old = "2026-11-01T00:00:00Z";
    for (const [table, type, field] of [["normalized_catalog", "domains", "domain,entry_type"], ["normalized_health", "health", "check_name,status"]]) {
      for (let i=0;i<2;i++) {
        const id=db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'fixture','','{}')").run(type,old).lastInsertRowid;
        db.prepare(`insert into ${table}(snapshot_id,collected_at,${field},raw_json) values(?,?,'fixture','OK','{}')`).run(id,old);
      }
    }
    pruneOperationalTables(db,now);
    for(const table of ["normalized_catalog","normalized_health"]) assert.equal(db.prepare(`select count(*) as n from ${table}`).get().n,1);
  } finally {db.close();}
});

test("counter charts retain small summaries and skip empty archived payloads", () => {
  const db=new Database(":memory:");
  try {
    ensureConsoleSchema(db);
    const insert=db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('traffic_summary',?,'fixture','',?)");
    insert.run('2026-11-20T01:00:00.000Z',JSON.stringify({totals:{client_observed_bytes:100,via_vps_bytes:40,direct_bytes:60}}));
    insert.run('2026-11-20T01:30:00.000Z','');
    pruneSnapshotPayloads(db,'2026-11-20T12:00:00.000Z');
    rebuildPreparedWindows(db,'2026-11-20T12:00:00.000Z');
    const prepared=JSON.parse(db.prepare("select payload_json from traffic_window_snapshots where kind='dashboard' and window='today' and traffic_class='all'").get().payload_json);
    assert.equal(prepared.dashboardAnalytics.trafficToday.points.length,1);
    assert.equal(prepared.dashboardAnalytics.trafficToday.points[0].totalBytes,100);
  } finally {db.close();}
});
