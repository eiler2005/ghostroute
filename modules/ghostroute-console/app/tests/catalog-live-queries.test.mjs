import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { bucketStartUtc, toMskKey } from "../src/lib/time/window.mjs";

const app = path.resolve(import.meta.dirname, "..");

// Load the real server selectors without compiling Next or opening the operator DB.
async function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "console-queries-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = path.join(tmp, "data");
  process.env.GHOSTROUTE_ALARM_STATE_MODE = "file";
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = tmp;
  process.env.GHOSTROUTE_CONSOLE_BUILD_COMMIT = "fixture";
  execFileSync(process.execPath, ["scripts/seed-gui-test-db.mjs"], { cwd: app, stdio: "pipe" });
  const lib = path.join(app, "src/lib/server");
  for (const name of ["paths", "alarm-state", "store", "selectors"]) {
    const source = fs.readFileSync(path.join(lib, name + ".ts"), "utf8");
    const js = stripTypeScriptTypes(source).replace(/from "([^"]+)"/g, (_, specifier) => {
      if (specifier.startsWith("./") && !specifier.endsWith(".mjs")) return 'from "' + specifier + '.mjs"';
      const url = specifier.startsWith(".") ? pathToFileURL(path.resolve(lib, specifier)) : import.meta.resolve(specifier);
      return 'from "' + url + '"';
    });
    fs.writeFileSync(path.join(tmp, name + ".mjs"), js);
  }
  const command = path.join(tmp, "modules/ghostroute-console/bin/alarm-state");
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "#!/bin/sh\ntouch alarm-command-called\necho '{}'\n", { mode: 0o700 });
  const store = await import(pathToFileURL(path.join(tmp, "store.mjs")));
  const db = store.getDb();
  t.after(() => db.close());
  const selectors = await import(pathToFileURL(path.join(tmp, "selectors.mjs")));
  const handler = stripTypeScriptTypes(fs.readFileSync(path.join(app, "src/app/api/live/route.ts"), "utf8"))
    .replaceAll(/"@\/lib\/server\/selectors\/\w+"/g, '"./selectors.mjs"')
    .replace('"next/server"', JSON.stringify(import.meta.resolve("next/server.js")));
  fs.writeFileSync(path.join(tmp, "live.mjs"), handler);
  const { GET } = await import(pathToFileURL(path.join(tmp, "live.mjs")));
  return { db, selectors, store, tmp, GET };
}

test("catalog skips missing leak snapshots and groups warnings using cached operator status", async t => {
  const { db, tmp, selectors } = await fixture(t);
  db.exec("delete from snapshots where type='leaks'");
  const now = new Date().toISOString();
  const snapshot = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('domains',?,'fixture','fixture','{}')")
    .run(now).lastInsertRowid;
  db.prepare("insert into normalized_catalog(snapshot_id,collected_at,domain,entry_type,raw_json) values(?,?,'catalog.invalid','managed','{}')")
    .run(snapshot, now);
  const insert = db.prepare("insert into alarm_events(id,snapshot_id,collected_at,source,title) values(?,?,?,'fixture','Repeated warning')");
  for (const id of ["first", "second"]) insert.run(id, snapshot, now);
  const archive = path.join(tmp, "data/snapshots");
  fs.mkdirSync(archive, { recursive: true });
  const scans = t.mock.method(fs, "readdirSync");
  const warnings = () => selectors.buildCatalogModel().alerts.filter(row => row.title === "Repeated warning");
  assert.deepEqual(warnings().map(row => row.count), [2]);
  fs.writeFileSync(path.join(tmp, "data/alarm-state-cache.json"), JSON.stringify({ alarms: { first: { status: "ack" } } }));
  selectors.clearDerivedCache();
  assert.deepEqual(warnings().map(row => row.status).sort(), ["ack", "open"]);
  db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('leaks',?,'fixture','fixture',?)")
    .run(now, JSON.stringify({ leaks: [{ label: "New leak signal" }] }));
  assert.ok(selectors.buildCatalogModel().alerts.some(row => row.title === "New leak signal"));
  assert.equal(scans.mock.calls.some(call => call.arguments[0] === archive), false);
  assert.equal(fs.existsSync(path.join(tmp, "alarm-command-called")), false);
});

test("catalog and cold live use the seeded SQLite read models", async t => {
  const { db, selectors, store, tmp, GET } = await fixture(t);
  const filters = { period: "today", route: "all", client: "all", channel: "all", confidence: "all", trafficClass: "all", search: "" };
  const { id } = db.prepare("select id from snapshots order by collected_at desc limit 1").get();
  const now = new Date().toISOString();
  db.exec(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 100000)
    insert into client_destination_by_lane(bucket_granularity,bucket_key,bucket_start_utc,destination_key)
    select '5min','2020-01-01T10:00','2020-01-01T07:00:00.000Z','old-' || n || '.invalid' from seq`);
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 20000)
    insert into normalized_catalog(snapshot_id,collected_at,domain,entry_type,raw_json)
    select ?, ?, 'example-' || n || '.invalid', 'candidates', '{"fixture":true}' from seq`).run(id, now);
  const dns = Array.from({ length: 500 }, (_, i) => ({
    domain: "sample-" + i + ".invalid", client: "fixture", qtype: "A", route: "Direct", count: i + 1,
  }));
  db.prepare("insert or replace into traffic_window_snapshots values('dns_counts','today','all',?,?,?,?,?)")
    .run(now, now, "seed", now, JSON.stringify({ rows: dns, generatedAt: now }));
  const prepare = db.prepare.bind(db);
  const bucket = bucketStartUtc(now, "5min");
  db.prepare(`insert into client_destination_by_lane(bucket_granularity,bucket_key,bucket_start_utc,destination_key,bytes,traffic_class)
    values ('5min', ?, ?, 'review.invalid', 5000000, 'client')`).run(toMskKey(bucket, "5min"), bucket);
  for (let i = 0; i < 15; i++) {
    db.prepare(`insert into decision_candidates(candidate_id,destination_key,proposed_action,created_at_utc,updated_at_utc)
      values (?, ?, ?, ?, ?)`).run("candidate-" + i, i === 1 ? "unrelated.invalid" : "review.invalid",
        i === 2 ? "monitor" : "investigate", now, now);
  }
  // Equal timestamps and byte values exercise the SQL id tie-breaker.
  db.prepare("update flow_sessions set bytes=1000, last_seen=?").run(now);
  const alarms = Object.fromEntries(db.prepare("select id from alarm_events").all().map(row => [row.id, { status: "ack" }]));
  fs.writeFileSync(path.join(tmp, "data/alarm-state-cache.json"), JSON.stringify({ alarms }));
  const plans = [], queries = [];
  db.prepare = sql => {
    const statement = prepare(sql);
    queries.push(sql);
    const all = statement.all.bind(statement);
    statement.all = (...args) => {
      if (sql.includes("from client_destination_by_lane")) {
        plans.push(prepare("explain query plan " + sql).all(...args).map(row => row.detail).join(" "));
      }
      return all(...args);
    };
    return statement;
  };
  const started = performance.now();
  const model = selectors.buildCatalogModel(filters);
  const preview = selectors.listCatalogDecisionPreview(filters);
  t.diagnostic("cold catalog + preview ms=" + Math.round(performance.now() - started));
  assert.equal(fs.existsSync(path.join(tmp, "alarm-command-called")), false);
  assert.ok(model.alerts.some(row => row.status === "ack"));
  assert.ok(queries.some(sql => /from normalized_catalog .*limit \?/.test(sql)));
  assert.ok(plans.length && plans.every(plan => /bucket_granularity=\? AND bucket_key>\? AND bucket_key<\?/.test(plan)), JSON.stringify(plans));
  assert.equal(model.catalog.length, 500);
  assert.deepEqual(model.catalog.map(row => row.domain), store.normalizedRows("normalized_catalog").slice(0, 500).map(row => row.domain));
  assert.equal(preview.length, 8);
  assert.ok(preview.every(row => row.destination_key === "review.invalid" && row.proposed_action === "investigate"));
  for (const search of ["", "review.invalid", "no-match"]) {
    const input = { ...filters, search, trafficClass: "client" };
    const full = selectors.buildIntelligenceModel(input);
    assert.deepEqual(selectors.listCatalogDecisionPreview(input), full.trafficIntelligence.candidates
      .filter(row => row.proposed_action === "investigate").slice(0, 8));
  }
  assert.equal(fs.existsSync(path.join(tmp, "alarm-command-called")), true);
  const compact = rows => JSON.parse(JSON.stringify(rows.map(({raw, evidence, evidence_json, ...row}) => row)));
  for (const extra of [{}, {}, { route: "Direct" }, { trafficClass: "client" }, { search: "sample-49" }, { client: "absent" }]) {
    const input = { ...filters, ...extra };
    const url = new URL("https://example.invalid/api/live?fresh=1&page=2&pageSize=5");
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
    queries.length = 0;
    const response = await GET({ nextUrl: url });
    const body = await response.json();
    assert.ok(queries.some(sql => sql.includes("from flow_sessions")), "fresh=1 must run the SQL again");
    assert.ok(!queries.some(sql => sql.includes("count(*) as count from flow_sessions")));
    assert.match(response.headers.get("server-timing"), /flows;dur=.*model;dur=.*events;dur=/);
    if (!Object.keys(extra).length) t.diagnostic(response.headers.get("server-timing"));
    const fullFlows = selectors.listFlowSessions({page: 1, pageSize: 8, filters: input, fastList: true});
    const fullDns = selectors.listDnsQueryLog({page: 1, pageSize: 12, filters: {...input, trafficClass: "all"}});
    const events = selectors.listLiveEvents({page: 2, pageSize: 5, filters: input});
    assert.deepEqual(body.flows, compact(fullFlows.rows));
    assert.deepEqual(body.dns, compact(fullDns.rows.slice(0, 6)));
    assert.deepEqual(body.events, compact(events.rows));
    assert.deepEqual(body.pagination, {total: events.total, page: 2, pageSize: 5, totalPages: events.totalPages});
  }
});
