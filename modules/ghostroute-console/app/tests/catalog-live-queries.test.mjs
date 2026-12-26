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
async function fixture(t, endpoint = "live", { cacheTtl } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "console-queries-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = path.join(tmp, "data");
  process.env.GHOSTROUTE_ALARM_STATE_MODE = "file";
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = tmp;
  process.env.GHOSTROUTE_CONSOLE_BUILD_COMMIT = "fixture";
  if (cacheTtl !== undefined) {
    const previousTtl = process.env.GHOSTROUTE_CONSOLE_DERIVED_CACHE_TTL_MS;
    process.env.GHOSTROUTE_CONSOLE_DERIVED_CACHE_TTL_MS = String(cacheTtl);
    t.after(() => {
      if (previousTtl === undefined) delete process.env.GHOSTROUTE_CONSOLE_DERIVED_CACHE_TTL_MS;
      else process.env.GHOSTROUTE_CONSOLE_DERIVED_CACHE_TTL_MS = previousTtl;
    });
  }
  execFileSync(process.execPath, ["scripts/seed-gui-test-db.mjs"], { cwd: app, stdio: "pipe" });
  const lib = path.join(app, "src/lib/server");
  for (const name of ["paths", "alarm-state", "store", "selectors"]) {
    const cacheProbe = name === "selectors" && cacheTtl !== undefined
      ? "\nexport { cacheGet, derivedCache };\n"
      : "";
    const source = fs.readFileSync(path.join(lib, name + ".ts"), "utf8") + cacheProbe;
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
  const display = stripTypeScriptTypes(fs.readFileSync(path.join(app, "src/app/live/service-display.ts"), "utf8"))
    .replace('"@/lib/traffic-window.mjs"', JSON.stringify(import.meta.resolve("../src/lib/traffic-window.mjs")));
  fs.writeFileSync(path.join(tmp, "service-display.mjs"), display);
  const handler = stripTypeScriptTypes(fs.readFileSync(path.join(app, "src/app/api", endpoint, "route.ts"), "utf8"))
    .replaceAll(/"@\/lib\/server\/selectors\/\w+"/g, '"./selectors.mjs"')
    .replace('"../../live/service-display"', '"./service-display.mjs"')
    .replace('"next/server"', JSON.stringify(import.meta.resolve("next/server.js")));
  fs.writeFileSync(path.join(tmp, endpoint + ".mjs"), handler);
  const { GET } = await import(pathToFileURL(path.join(tmp, endpoint + ".mjs")));
  return { db, selectors, store, tmp, GET };
}

test("channel apps rank prepared clients before reading destination evidence", async t => {
  const { db, selectors } = await fixture(t);
  const day = Date.parse(bucketStartUtc(new Date(), "day"));
  t.mock.timers.enable({ apis: ["Date"], now: day + 12 * 60 * 60_000 });
  const bucket = new Date(Date.now() - 300_000).toISOString();
  const channel = "Fixture channel";
  const rawClient = "raw-fixture-client";
  const preferred = "prepared-fixture-client";
  db.prepare(`insert into client_traffic_5min
      (bucket_start_utc,bucket_msk_key,client_key,channel,bytes,unknown_bytes) values (?,?,?,?,120,120)`).run(bucket, bucket, rawClient, channel);
  const addEvidence = db.prepare(`insert into client_destination_by_lane
     (bucket_granularity,bucket_key,bucket_start_utc,client_key,channel,traffic_class,traffic_lane,destination_key,bytes,unknown_bytes)
     values ('5min',?,?,?,?,'client','client_observed','youtube.com',?,?)`);
  addEvidence.run(bucket, bucket, rawClient, channel, 120, 120);
  addEvidence.run(bucket, bucket, preferred, channel, 60, 60);
  const prepared = [
    ...Array.from({ length: 20 }, (_, index) => ({ channel, client: `low-${index}`, bytes: 1 })),
    { channel, client: preferred, label: "Prepared", bytes: 100 },
  ];
  db.prepare(`update traffic_window_snapshots
     set payload_json=json_set(payload_json,'$.dashboardAnalytics.channelClients',json(?))
     where kind='dashboard' and window='today' and traffic_class='all'`).run(JSON.stringify(prepared));
  const options = { channel };
  const appBytes = period => selectors.channelAppsForPeriod(period, options).map(row => [row.client, row.bytes]);
  assert.deepEqual(appBytes("today"), [[preferred, 60]]);
  assert.deepEqual(selectors.channelClientsForPeriod("today"), prepared, "app ranking leaves the cached order intact");
  assert.deepEqual(appBytes("last7"), [[rawClient, 120]]);
  db.exec("delete from traffic_window_snapshots where kind='dashboard' and window='today' and traffic_class='all'");
  assert.deepEqual(appBytes("today"), [[rawClient, 120]]);
});

test("DNS selector drops expired versions and bounds a burst of distinct cache keys", async t => {
  const { db, selectors, GET } = await fixture(t, "dns", { cacheTtl: 300_000 });
  const writer = new db.constructor(db.name);
  t.after(() => writer.close());
  const day = Date.parse(bucketStartUtc(new Date(), "day"));
  t.mock.timers.enable({ apis: ["Date"], now: day + 12 * 60 * 60_000 });
  const url = new URL("https://example.invalid/api/dns?pageSize=50");
  const query = async () => {
    const response = await GET({ nextUrl: url });
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await query();
  assert.ok(initial.queries.length > 0);
  const cache = selectors.derivedCache;
  const queryEntries = () => [...cache].filter(([key]) => key.startsWith("list-dns-query-log:"));
  const [[initialKey, initialEntry]] = queryEntries();
  assert.deepEqual(await query(), initial);
  assert.equal(cache.get(initialKey), initialEntry, "an unchanged request reuses the cached result");

  const publish = writer.prepare(
    "insert into snapshots(type,collected_at,source,path,payload_json) values('traffic_facts',?,'fixture','fixture','{}')"
  );
  for (let count = 0; count < 12; count++) {
    t.mock.timers.tick(60_000);
    publish.run(new Date().toISOString());
    assert.deepEqual(await query(), initial);
  }
  assert.equal(cache.has(initialKey), false);
  assert.equal(queryEntries().length, 5, "a read after each publication caches a new DB version");
  assert.ok([...cache.values()].every(entry => entry.expiresAt > Date.now()));

  for (let page = 2; page <= 280; page++) {
    url.searchParams.set("page", String(page));
    await query();
  }
  assert.equal(cache.size, 256);

  url.searchParams.delete("page");
  url.searchParams.set("fresh", "1");
  assert.deepEqual(await query(), initial);
  assert.equal(queryEntries().length, 1, "fresh=1 clears then rebuilds the requested result");

  const size = cache.size;
  assert.throws(() => selectors.cacheGet("fixture-error", () => { throw new Error("fixture"); }), /fixture/);
  assert.equal(cache.size, size, "a build failure is never cached");
});

test("disabling the derived cache skips all writes to it", async t => {
  const { selectors, GET } = await fixture(t, "dns", { cacheTtl: 0 });
  const nextUrl = new URL("https://example.invalid/api/dns?pageSize=50");
  const response = await GET({ nextUrl });
  assert.ok((await response.json()).queries.length > 0);
  assert.equal(selectors.derivedCache.size, 0);
});

test("today's flow lists keep the last prepared sessions until the next publication and expire at Moscow midnight", async t => {
  const { db, selectors, GET } = await fixture(t, "flows");
  const day = Date.parse(bucketStartUtc(new Date(), "day"));
  const at = delta => new Date(day + delta).toISOString();
  const msk = (delta, offset) => at(delta + 3 * 3600000).replace("Z", offset);
  t.mock.timers.enable({ apis: ["Date"], now: day + 86400000 - 1 });
  db.exec("delete from flow_sessions");
  const prior = db.prepare("select id from snapshots where type='traffic_facts'").pluck().get();
  db.prepare("update snapshots set collected_at=? where id=?").run(msk(86399997, "+0300"), prior);
  const snapshot = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'fixture','fixture','{}')");
  const session = db.prepare(`insert into flow_sessions(id,snapshot_id,collected_at,display_ts_utc,last_seen,client,destination,bytes)
    values(?,?,?,?,?,'test-home-laptop',?,1000)`);
  session.run("previous", prior, at(1), "", msk(86399997, "+03:00"), "prepared.invalid");
  session.run("old-event", prior, at(1), msk(-1, "+0300"), at(1), "yesterday.invalid");
  session.run("system", prior, at(1), at(1), at(1), "localhost");
  session.run("old-snapshot", snapshot.run("traffic", msk(-1, "+03:00")).lastInsertRowid, at(-1), at(1), at(1), "old.invalid");
  session.run("other", snapshot.run("traffic_summary", at(2)).lastInsertRowid, at(2), "", at(2), "summary.invalid");
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 4995)
    insert into flow_sessions(id,snapshot_id,collected_at,last_seen,client,destination,bytes)
    select 'earlier-' || n, ?, ?, ?, 'Fixture', 'earlier.invalid', 5000 from seq`).run(prior, at(1), at(-1));
  const next = snapshot.run("traffic_facts", at(86399998)).lastInsertRowid;
  const prepare = db.prepare.bind(db);
  const queries = [], plans = [];
  db.prepare = sql => {
    queries.push(sql);
    const statement = prepare(sql);
    if (sql.includes("from flow_sessions") && sql.includes("from snapshots")) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        plans.push(prepare("explain query plan " + sql).all(...args).map(row => row.detail).join(" "));
        return all(...args);
      };
    }
    return statement;
  };
  const filters = { period: "today", trafficClass: "all" };
  const ids = rows => rows.map(row => row.id);
  const check = async expected => {
    const response = await GET({ nextUrl: new URL("https://example.invalid/api/flows") });
    const body = await response.json();
    assert.deepEqual(ids(body.flows), expected);
    assert.equal(body.total, expected.length);
    assert.deepEqual(ids(selectors.listFlowSessions({ filters, fastList: true, presentationWeight: true }).rows), expected);
    assert.deepEqual(ids(selectors.listLiveFlowPreview(filters)), expected);
  };
  await check(["previous"]);
  assert.ok(plans.length && plans.every(plan => /SEARCH s USING .*idx_snapshots_type_collected/.test(plan)
    && /SEARCH f .*idx_flow_sessions_snapshot_bytes/.test(plan)), JSON.stringify(plans[0]));
  assert.ok(plans.every(plan => /SEARCH flow_sessions USING .*idx_flow_sessions_visible_day/.test(plan)),
    "Live and Flow Explorer must use the visible session range instead of decoding every evidence payload");
  assert.ok(!queries.some(sql => /from normalized_flows|payload_json.*from snapshots/is.test(sql)));
  assert.deepEqual(ids(selectors.listFlowSessions({ filters: { ...filters, trafficClass: "client" }, fastList: true }).rows), ["previous"]);
  assert.deepEqual(ids(selectors.listFlowSessions({ filters, fastList: true, diagnostics: true }).rows).sort(), ["previous", "system"]);
  session.run("new", next, at(3), "", at(3), "new.invalid");
  await check(["new"]);
  t.mock.timers.tick(1);
  await check([]);
});

test("legacy databases without prepared flow rows still use normalized traffic", async t => {
  const { db, GET } = await fixture(t, "flows");
  db.exec("delete from flow_sessions");
  const response = await GET({ nextUrl: new URL("https://example.invalid/api/flows") });
  assert.ok((await response.json()).flows.length > 0);
});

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
    if (sql.includes("from client_destination_by_lane")) {
      for (const method of ["all", "iterate"]) {
        const execute = statement[method].bind(statement);
        statement[method] = (...args) => {
          plans.push(prepare("explain query plan " + sql).all(...args).map(row => row.detail).join(" "));
          return execute(...args);
        };
      }
    }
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
  const catalogQueries = plans.length;
  selectors.measuredClientDestinations("fixture-client", filters);
  const clientPlans = plans.slice(catalogQueries);
  assert.ok(clientPlans.length && clientPlans.every(plan => /bucket_granularity=\? AND bucket_key>\? AND bucket_key<\?/.test(plan)),
    JSON.stringify(clientPlans));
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
  queries.length = 0;
  const service = await GET({ nextUrl: new URL("https://example.invalid/api/live?view=service&fresh=1&trafficClass=client&pageSize=5") });
  assert.equal(service.headers.get("cache-control"), "no-store");
  assert.match(service.headers.get("server-timing"), /^events;dur=[\d.]+$/);
  assert.ok(queries.some(sql => /\bfrom\s+events\b/i.test(sql)));
  assert.ok(!queries.some(sql => /\b(flow_sessions|traffic_window_snapshots)\b/i.test(sql)));
  const body = await service.json();
  const expected = selectors.listLiveEvents({ page: 1, pageSize: 5, filters: { ...filters, trafficClass: "service_background" } });
  assert.ok(expected.total > 0);
  assert.deepEqual(body.events.map(row => row.id), expected.rows.map(row => row.id));
  assert.equal(body.pagination.total, expected.total);
  assert.deepEqual(Object.keys(body).sort(), ["events", "pagination", "view"]);
  for (const extra of [{}, { route: "Direct" }, { search: "no-such-event.invalid" }, { client: "absent" }]) {
    const filter = { ...filters, ...extra, trafficClass: "service_background" };
    queries.length = 0;
    const preview = selectors.listLiveServicePreview({ filters: { ...filter, trafficClass: "client" }, pageSize: 1 });
    assert.ok(!queries.some(sql => /group by client, client_ip, channel, resolved_destination/i.test(sql)));
    const exact = selectors.listLiveEvents({ page: 1, pageSize: 1, filters: filter });
    assert.deepEqual(preview.rows, exact.rows);
    assert.equal(preview.hasMore, exact.total > 1);
    assert.equal(preview.total, exact.total > 1 ? null : exact.total);
  }
});
