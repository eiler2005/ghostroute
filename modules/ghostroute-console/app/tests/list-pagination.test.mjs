import test from "node:test";
import { toMskKey } from "../src/lib/time/window.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use the real selectors and the seeded database in an isolated test process.
const root = mkdtempSync(join(tmpdir(), "console-list-"));
process.env.GHOSTROUTE_CONSOLE_DATA_DIR = join(root, "fixture");
process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
process.env.GHOSTROUTE_ALARM_STATE_MODE = "file";
test.after(() => rmSync(root, { recursive: true, force: true }));
execFileSync(process.execPath, ["scripts/seed-gui-test-db.mjs"], { cwd: join(import.meta.dirname, "..") });
const registryFile = join(process.env.GHOSTROUTE_CONSOLE_DATA_DIR, "device-attribution.json");
const registry = JSON.parse(readFileSync(registryFile));
registry.clients.inactive = { label: "Test/Inactive", device_key: "inactive" };
writeFileSync(registryFile, JSON.stringify(registry));
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(/^\.{1,2}\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
  },
});
const { getDb, knownDeviceRows } = await import("../src/lib/server/store.ts");
const selectors = await import("../src/lib/server/selectors.ts");
const { appEvidence, appFilterParams } = await import("../src/lib/server/selectors/apps.ts");
const { clientUsageForDevice } = await import("../src/lib/server/selectors/clients.ts");
hooks.deregister();
const db = getDb();
test.after(() => db.close());
const filters = { period: "today", trafficClass: "all" };

test("client visibility and application totals do not depend on the cached page", () => {
  const active = selectors.listClientInventory({ filters });
  assert.ok(active.hiddenInactive > 0);
  assert.equal(selectors.listClientInventory({ filters, showInactive: true }).total, active.total + active.hiddenInactive);
  const families = selectors.listAppFamilyRows({ filters, pageSize: 100 });
  assert.ok(families.total > 1);
  assert.equal(selectors.listAppFamilyRows({ filters, pageSize: 1 }).totalBytes,
    families.rows.reduce((total, row) => total + row.bytes, 0));
});

test("Live keeps the caller's current flow values when IDs match a cached page", () => {
  const read = bytes => selectors.buildLiveModel(filters, [{ id: "fixture", bytes }]);
  assert.equal(read(10).flows[0].bytes, 10);
  assert.equal(read(20).flows[0].bytes, 20);
  assert.deepEqual(selectors.buildLiveModel(filters).flows, []);
});

test("event stream metadata preserves diagnostic freshness and alerts", () => {
  const full = selectors.buildPagedEvidenceContext(filters, []);
  const { freshnessMinutes, freshnessStatus, alerts } = full;
  assert.deepEqual(selectors.liveStreamMetadata(filters), { freshnessMinutes, freshnessStatus, alerts });
});

test("Live pagination counts both streams and observes writes without a new snapshot", () => {
  const count = db.prepare("select (select count(*) from events) + (select count(*) from route_decisions)").pluck().get();
  const read = page => selectors.listLiveEvents({ filters, page, pageSize: 5 });
  assert.equal(read(1).total, count);
  assert.equal(read(2).total, count);
  assert.equal(new Set([...read(1).rows, ...read(2).rows].map(row => row.id)).size, 10);
  db.exec("delete from events where id=(select max(id) from events)");
  assert.equal(read(1).total, count - 1);
});

test("Live personal cloud rows retain their classification and registered identity", () => {
  const now = new Date().toISOString();
  db.prepare("insert into events(event_type,occurred_at,client,destination) values ('fixture',?,'Test/Home Laptop','fixture.icloud.com')").run(now);
  const result = selectors.listLiveEvents({ filters: { ...filters, trafficClass: "personal_cloud", search: "fixture.icloud.com" } });
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].trafficClass, "personal_cloud");
});

test("flow filtering includes lower-volume matches beyond the first 500 rows", () => {
  const now = new Date().toISOString();
  const id = db.prepare("select id from snapshots where type='traffic_facts'").pluck().get();
  db.exec("delete from flow_sessions");
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 504)
    insert into flow_sessions(id,snapshot_id,collected_at,last_seen,client,destination,bytes,traffic_class)
    select 'f-' || n, ?, ?, ?, 'test-home-laptop', 'lookup.invalid', 600 - n,
      case when n > 500 then 'service_background' else 'client' end from seq`).run(id, now, now);
  const input = { ...filters, trafficClass: "service_background" };
  const page = selectors.listFlowSessions({ filters: input, pageSize: 2, page: 2, fastList: true });
  assert.equal(page.total, 4);
  assert.deepEqual(page.rows.map(row => row.id), ["f-503", "f-504"]);
  assert.equal(selectors.getTrafficRowById(page.rows[0].id).id, "f-503");
  assert.equal(selectors.listLiveFlowPreview(input).length, 4);

  const read = (page, maxRows) => selectors.listFlowSessions({ filters, pageSize: 10, page, maxRows, fastList: true });
  assert.equal(read(1).total, 504);
  assert.deepEqual(read(51).rows.map(row => row.id), ["f-501", "f-502", "f-503", "f-504"]);
  assert.equal(read(52).total, 504);
  assert.deepEqual(read(52).rows, []);
  assert.equal(read(51, 502).total, 502);
  assert.equal(read(51, 502).rows.length, 2);
  assert.equal(read(52, 502).total, 502);
});

test("DNS counts refresh when a prepared window is published before the next snapshot", () => {
  const write = db.prepare("insert or replace into traffic_window_snapshots values('dns_counts','today','all',?,?,?,?,?)");
  const now = new Date().toISOString();
  const read = () => selectors.listDnsQueryLog({ filters, pageSize: 1 });
  for (const n of [1, 2]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      domain: `test-${i}.invalid`, client: "test-home-laptop", qtype: "A", route: "Direct", count: 3,
    }));
    write.run(now, now, "generation-" + n, now, JSON.stringify({ rows }));
    assert.equal(read().total, n);
    assert.equal(read().totalPages, n);
  }
  assert.equal(selectors.listDnsQueryLog({ filters, pageSize: 1, page: 2 }).rows[0].domain, "test-1.invalid");
});

test("Live count and final page stay scoped across the retained streams", t => {
  const now = new Date().toISOString();
  db.exec("delete from events; delete from route_decisions");
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 50000)
    insert into events(event_type,occurred_at,client,destination)
    select 'fixture', ?, 'Test/Home Laptop',
      case when n % 2 = 0 then 'ocsp.apple.com' else 'fixture.icloud.com' end from seq`).run(now);
  db.exec(`insert into route_decisions(occurred_at,client,destination)
    select occurred_at,client,destination from events order by id limit 5000`);
  const prepare = db.prepare.bind(db);
  let orderedReads = 0;
  const countPlans = [];
  t.mock.method(db, "prepare", sql => {
    const statement = prepare(sql);
    if (/from (events|route_decisions)\b/i.test(sql) && /group by/i.test(sql)) {
      const placeholders = Array(sql.match(/\?/g)?.length || 0).fill("");
      countPlans.push(...prepare("explain query plan " + sql).all(...placeholders).map(row => row.detail));
    }
    if (/from events[\s\S]*order by occurred_at desc, id desc, kind asc/i.test(sql)) {
      const iterate = statement.iterate.bind(statement);
      statement.iterate = function* (...params) {
        for (const row of iterate(...params)) {
          orderedReads++;
          yield row;
        }
      };
    }
    return statement;
  });
  const first = selectors.listLiveEvents({ filters: { ...filters, period: "today", trafficClass: "service_background" }, pageSize: 50 });
  assert.equal(first.total, 27500);
  assert.equal(first.rows.length, 50);
  assert.ok(orderedReads >= 50 && orderedReads <= 102, "stop the wide stream after one page of matches");
  for (const table of ["events", "route_decisions"]) {
    assert.ok(countPlans.some(plan => plan.includes(`SEARCH ${table} USING COVERING INDEX idx_${table}_live_class`)),
      `Live total must skip evidence payloads in ${table}: ${countPlans.join(", ")}`);
  }
  const query = { ...filters, search: "apple.com", trafficClass: "service_background" };
  const page = selectors.listLiveEvents({ filters: query, page: 550, pageSize: 50 });
  assert.equal(page.total, 27500);
  assert.equal(page.totalPages, 550);
  assert.equal(new Set(page.rows.map(row => row.id)).size, 50);
  assert.ok(page.rows.every(row => row.trafficClass === query.trafficClass));
  assert.equal(selectors.listLiveEvents({ filters: { ...filters, search: "%" } }).total, 0);
  assert.equal(selectors.listLiveEvents({ filters }).total, 55000);
  assert.equal(selectors.listLiveEvents({ filters: { period: "today" } }).total, 0);
});

test("Live classified pages keep mixed-stream ordering and destination fallbacks", () => {
  db.exec("delete from events; delete from route_decisions");
  const now = new Date().toISOString();
  db.prepare(`insert into events(id,event_type,occurred_at,destination,dns_qname,summary,destination_ip)
    values (1,'fixture',?,'','','ocsp.apple.com','198.51.100.10'),
           (2,'fixture',?,'','ocsp.apple.com','sample summary','198.51.100.11'),
           (3,'fixture',?,'sample.invalid','ocsp.apple.com','','198.51.100.12')`).run(now, now, now);
  db.prepare(`insert into route_decisions(id,occurred_at,destination,dns_qname,destination_ip)
    values (2,?,'','ocsp.apple.com','198.51.100.13'), (3,?,'','','198.51.100.14')`).run(now, now);

  const all = selectors.listLiveEvents({ filters });
  const background = all.rows.filter(row => row.trafficClass === "service_background");
  assert.deepEqual(background.map(row => row.id), ["event:2", "route_decision:2", "event:1"]);
  const serviceFilters = { ...filters, trafficClass: "service_background" };
  const first = selectors.listLiveEvents({ filters: serviceFilters, pageSize: 2 });
  const second = selectors.listLiveEvents({ filters: serviceFilters, pageSize: 2, page: 2 });
  assert.equal(first.total, 3);
  assert.equal(second.total, 3);
  assert.deepEqual([...first.rows, ...second.rows], background);
});

test("Live today keeps only the current Moscow day across both streams", t => {
  db.exec("delete from events; delete from route_decisions");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-11T20:59:59.999Z") });
  const dayMs = 24 * 60 * 60 * 1000;
  const mskOffsetMs = 3 * 60 * 60 * 1000;
  const startMs = Math.floor((Date.now() + mskOffsetMs) / dayMs) * dayMs - mskOffsetMs;
  const boundary = new Date(startMs).toISOString();
  const priorDay = new Date(startMs - 1000).toISOString();
  const insertEvent = db.prepare("insert into events(event_type,occurred_at,client,destination) values('fixture', ?, 'Test/Home Laptop', 'ocsp.apple.com')");
  const insertRoute = db.prepare("insert into route_decisions(occurred_at,client,destination) values(?, 'Test/Home Laptop', ?)");
  const tomorrow = new Date(startMs + dayMs).toISOString();
  insertEvent.run(tomorrow);
  insertEvent.run(tomorrow);
  insertEvent.run(priorDay);
  insertEvent.run(boundary);
  insertRoute.run(priorDay, "ocsp.apple.com");
  insertRoute.run(boundary, "fixture.icloud.com");
  const today = { period: "today", client: "all", trafficClass: "all" };
  const live = selectors.listLiveEvents({ filters: today });
  assert.equal(live.total, 2);
  assert.equal(live.rows.length, 2);
  assert.ok(live.rows.every(row => row.occurred_at === boundary));
  const service = selectors.listLiveEvents({ filters: { ...today, trafficClass: "service_background" } });
  assert.equal(service.total, 1);
  assert.equal(service.rows.length, 1);
  assert.ok(service.rows.every(row => row.trafficClass === "service_background"));
  const retained = { ...today, period: "all" };
  assert.equal(selectors.listLiveEvents({ filters: retained }).total, 6);
  assert.equal(selectors.listLiveEvents({ filters: { ...retained, trafficClass: "service_background" } }).total, 5);

  // The next day must invalidate the rows and grouped counts without a write.
  t.mock.timers.tick(1);
  assert.equal(selectors.listLiveEvents({ filters: today }).total, 2);
  const next = selectors.listLiveEvents({ filters: { ...today, trafficClass: "service_background" } });
  assert.equal(next.total, 2);
  assert.ok(next.rows.every(row => row.occurred_at === tomorrow));
});

test("Apps filter lane evidence before merging domains and keep the client total out of slices", () => {
  const client = "fixture-app";
  const target = { client_key: client, id: client, aliases: ["secondary-device"], total_bytes: 10_000_000 };
  const now = new Date().toISOString();
  const write = db.prepare(`insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,channel,route,confidence,traffic_class,destination_key,bytes)
    values ('5min',?,?,?,?,?,?,?,?,?)`);
  const key = toMskKey(now, "5min");
  write.run(key, now, "secondary-device", "A", "VPS", "observed", "client", "www.youtube.com", 999);
  write.run(key, now, client, "A", "VPS", "observed", "client", "www.youtube.com", 101);
  write.run(key, now, client, "B", "VPS", "observed", "client", "www.youtube.com", 202);
  write.run(key, now, client, "A", "Direct", "observed", "client", "www.youtube.com", 303);
  write.run(key, now, client, "A", "VPS", "estimated", "client", "www.youtube.com", 404);
  write.run(key, now, client, "A", "VPS", "observed", "personal_cloud", "www.youtube.com", 505);
  write.run(key, now, client, "A", "VPS", "observed", "service_background", "service.example.invalid", 606);
  write.run(key, now, client, "A", "VPS", "observed", "unclassified", "uncatalogued.example.invalid", 707);
  const read = (scope, clientTarget = target) =>
    selectors.listAppFamilyRows({ clientTarget, filters: { ...filters, client, ...scope }, pageSize: 1 });
  const strict = { channel: "A", route: "VPS", confidence: "observed", trafficClass: "client" };
  assert.equal(read(strict).totalBytes, 101);
  assert.equal(read({ trafficClass: "client" }).totalBytes, 1010);
  assert.equal(read({ trafficClass: "service_background" }).totalBytes, 606);
  assert.equal(read({ channel: "B" }).totalBytes, 202);
  assert.equal(read({ route: "Direct" }).totalBytes, 303);
  assert.equal(read({ confidence: "estimated" }).totalBytes, 404);
  assert.equal(read({ route: "Unknown" }).total, 0);
  assert.equal(read({}).totalBytes, target.total_bytes);
  assert.equal(read({}).namedBytes, 1515);
  assert.equal(read({ trafficClass: "unclassified" }).namedBytes, 0);
  assert.equal(read({}).rows[0].bytes, target.total_bytes - 1515 - 707);
  assert.equal(read({}, { ...target, total_bytes: 20_000_000 }).totalBytes, 20_000_000);
  db.prepare("update client_destination_by_lane set bytes = bytes + 1 where client_key = ?").run(client);
  assert.equal(read(strict).totalBytes, 102);
});

test("Apps keep unassigned bytes outside named families even when a vendor or product is known", () => {
  const client = "fixture-shared-delivery";
  const write = db.prepare(`insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,confidence,traffic_class,destination_key,bytes)
    values ('5min',?,?,?,'observed',?,?,?)`);
  const now = new Date().toISOString();
  const key = toMskKey(now, "5min");
  write.run(key, now, client, "client", "my.konami.net.edgekey.net", 20);
  write.run(key, now, client, "client", "child.my.konami.net.edgekey.net", 30);
  write.run(key, now, client, "client", "other.cloudfront.net", 40);
  write.run(key, now, client, "client", "ads.youtube.com", 10);
  write.run(key, now, client, "service_background", "maps.googleapis.com", 15);
  const clientTarget = { client_key: client, id: client };
  const apps = selectors.listAppFamilyRows({ clientTarget, filters: { ...filters, client, trafficClass: "client" } });
  assert.equal(apps.totalBytes, 100);
  assert.equal(apps.namedBytes, 20);
  assert.equal(apps.rows.find(row => row.app_family === "Games").bytes, 20);
  const system = selectors.listAppFamilyRows({ clientTarget, filters: { ...filters, client, trafficClass: "service_background" } });
  assert.equal(system.totalBytes, 15);
  assert.equal(system.namedBytes, 0);
});

test("Apps keep measured per-client history isolated in every lane", () => {
  const now = new Date().toISOString();
  const insert = db.prepare(`insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,channel,route,confidence,traffic_class,destination_key,bytes)
    values ('5min',?,?,?,?,'VPS','observed','client',?,?)`);
  const channels = ["Home Wi-Fi/LAN", "A/Home Reality", "Channel B", "Channel C", "Channel D",
    "Channel M", "Channel Snell", "Channel Amn", "Channel anyT"];
  const key = toMskKey(now, "5min");
  for (const [i, channel] of channels.entries()) {
    insert.run(key, now, "history-a", channel, "meet.google.com", 101 + i);
    insert.run(key, now, "history-b", channel, "www.youtube.com", 901 + i);
  }
  for (const [i, channel] of channels.entries()) {
    for (const [client, family, amount] of [["history-a", "Google Meet", 101], ["history-b", "YouTube", 901]]) {
      const result = selectors.listAppFamilyRows({
        clientTarget: { id: client, client_key: client, label: "Shared display label", total_bytes: 99999 },
        filters: { ...filters, client, channel, trafficClass: "client" },
      });
      assert.equal(result.namedBytes, amount + i, channel);
      assert.deepEqual(result.rows.map(row => [row.app_family, row.bytes]), [[family, amount + i]], channel);
    }
  }
});

test("Apps group every destination of the selected device before ranking and paging", () => {
  const client = "fixture-many-sites";
  const now = new Date().toISOString();
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 505)
    insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,traffic_class,destination_key,bytes)
    select '5min',?,?,?,'client',n || '.googlevideo.com',100 from seq`).run(toMskKey(now, "5min"), now, client);
  const clientTarget = { client_key: client, id: client, total_bytes: 50_500 };
  const result = selectors.listAppFamilyRows({ clientTarget, filters: { ...filters, client } });
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].app_family, "YouTube");
  assert.equal(result.rows[0].bytes, 50_500);
  assert.equal(result.namedBytes, 50_500);
  assert.equal(selectors.listClientAppFamilies(clientTarget, "today", { limit: 1 })[0].bytes, 50_500);
});

test("Apps preserve an explicit device across evidence filters and search devices only", () => {
  const selected = appEvidence(filters, 1, 25, false).appDeviceRows[0];
  const query = { ...filters, client: selected.id, search: selected.label };
  const full = appEvidence(query, 1, 100, false);
  assert.equal(full.selectedClientId, selected.id);
  assert.equal(full.filtered, false);
  assert.ok(full.totalBytes > 0);
  assert.equal(full.namedBytes, appEvidence(query, 1, 1, false).namedBytes);
  const empty = appEvidence({ ...query, channel: "fixture-absent" }, 1, 25, false);
  assert.equal(empty.selectedClientId, selected.id);
  assert.equal(empty.filtered, true);
  assert.equal(empty.totalBytes, 0);
  assert.deepEqual(empty.dnsRows, full.dnsRows);
});

test("Apps pairs a channel counter with the exact profile's connections without assigning its bytes", () => {
  const client = "fixture-profile-C";
  const now = new Date().toISOString();
  const row = { client_key: client, client_label: client, channel: "Channel C", bytes: 5_000_000, unknown_bytes: 5_000_000 };
  db.prepare("insert or replace into traffic_window_snapshots values('clients','today','all',?,?,?,?,?)")
    .run(now, now, "channel-activity", now, JSON.stringify({ rows: [row] }));
  const evidence = appEvidence({ ...filters, client }, 1, 25, false);
  assert.equal(evidence.appDeviceRows.find(r => r.client_key === client).profile_connections, 1235);
  assert.equal(evidence.selected.total_bytes, 5_000_000);
  assert.equal(evidence.namedBytes, 0);
  const { activity } = clientUsageForDevice(evidence.selected, filters, {});
  assert.equal(activity.appConnections, 1234);
  assert.deepEqual(activity.rows.map(r => r.label), ["Google Meet"]);
  assert.equal(activity.rows[0].bytes, undefined);
  assert.equal(clientUsageForDevice(evidence.selected, { ...filters, channel: "Channel B" }, {}).activity.connections, 0);
});

test("Apps refresh device inventory and residual after a prepared window changes", () => {
  const write = db.prepare("insert or replace into traffic_window_snapshots values('clients','today','all',?,?,?,?,?)");
  const now = new Date().toISOString();
  const client = "fixture-inventory";
  const query = { ...filters, client };
  for (const total of [5_000_000, 6_000_000]) {
    const row = { client_key: client, client_label: client, bytes: total, unknown_bytes: total };
    write.run(now, now, "generation-" + total, now, JSON.stringify({ rows: [row] }));
    const result = appEvidence(query, 1, 25, false);
    assert.equal(result.selectedClientId, client);
    assert.equal(result.appDeviceRows.find(item => item.id === client)?.total_bytes, total);
    assert.equal(result.totalBytes, total);
    assert.equal(result.namedBytes, 0);
  }
});

test("Dashboard and Budget refresh when the prepared window changes between snapshots", () => {
  const now = new Date().toISOString();
  const write = db.prepare("insert or replace into traffic_window_snapshots values('dashboard','week','client',?,?,?,?,?)");
  const scope = { period: "week", trafficClass: "client" };
  for (const observedBytes of [3000, 4000]) {
    const totals = { observedBytes, viaVpsBytes: 0, directBytes: observedBytes, unknownBytes: 0 };
    write.run(now, now, "generation-" + observedBytes, now, JSON.stringify({ totals }));
    assert.equal(selectors.buildDashboardModel(scope).totals.observedBytes, observedBytes);
    assert.equal(selectors.buildBudgetModel(scope).totals.observedBytes, observedBytes);
  }
});

test("Apps links preserve device, window and DNS mode without duplicate or stale parameters", () => {
  const query = { period: "week", route: "Direct", channel: "Example & test", confidence: "estimated",
    trafficClass: "client", client: "fixture-previous", search: "Test/Device" };
  const links = new URLSearchParams(appFilterParams(query, true, "fixture-selected"));
  assert.deepEqual(Object.fromEntries(links), { ...query, client: "fixture-selected", showServiceDns: "1" });
  assert.equal(links.size, Object.keys(query).length + 1);
  assert.deepEqual(appFilterParams({ ...filters, client: "all", search: "Test" }, false), { search: "Test" });
});

test("active unassigned LAN devices keep distinct masked labels over inactive report history", () => {
  const now = new Date().toISOString();
  const sources = ["10.0.0.42", "10.0.0.27"];
  const rows = sources.map(ip => {
    db.prepare(`insert into normalized_devices(snapshot_id,snapshot_type,collected_at,device_id,label,ip,channel,raw_json)
      values(1,'traffic_summary',?,?,'lan-host-01',?,'Home Wi-Fi/LAN','{}')`).run(now, ip, ip);
    return { client_key: ip, client_label: "Unknown LAN device", bytes: 120, direct_bytes: 120 };
  });
  db.prepare("insert or replace into traffic_window_snapshots values('clients','today','all',?,?,?,?,?)")
    .run(now, now, "lan-labels", now, JSON.stringify({ rows }));
  for (const client of sources) {
    const result = selectors.listClientInventory({ filters: { ...filters, client } });
    assert.equal(result.total, 1);
    assert.equal(result.rows[0].device_label, "LAN device · …" + client.split(".").pop());
    assert.equal(result.rows[0].total_bytes, 120);
    assert.equal(result.rows[0].client_attributed, false);
  }
});

test("server fallback reads the original address instead of a previous owner", () => {
  const ip = "10.0.0.43";
  const raw = { client_key: ip, client_label: ip, client_ip: ip, mac_address: "02:00:00:00:00:43" };
  db.prepare(`insert into normalized_devices(snapshot_id,snapshot_type,collected_at,device_id,label,ip,channel,raw_json)
    values(1,'traffic_facts',?,'inactive','Test/Inactive',?,'Home Wi-Fi/LAN',?)`)
    .run(new Date().toISOString(), ip, JSON.stringify(raw));
  const row = knownDeviceRows().find(device => device.ip === ip);
  assert.equal(row.device_id, ip);
  assert.equal(row.label, ip);
  assert.equal(row.mac, raw.mac_address);
  assert.deepEqual(row.raw, raw);
});

test("flow details do not borrow the name of a profile using the same address", () => {
  const ip = "192.0.2.37", now = new Date().toISOString();
  const profile = { client_key: "inactive", client_ip: ip, channel: "A/Home Reality", identity_confidence: "profile" };
  db.prepare(`insert into device_inventory(device_key,label,ip,profile,channel,last_seen,evidence_json)
    values ('inactive','Test/Inactive',?,'inactive',?,?,?)`).run(ip, profile.channel, now, JSON.stringify(profile));
  db.prepare(`insert into normalized_devices(snapshot_id,snapshot_type,collected_at,device_id,label,ip,channel,raw_json)
    values (1,'traffic_facts',?,'inactive','Test/Inactive',?,?,?)`).run(now, ip, profile.channel, JSON.stringify(profile));
  const add = db.prepare(`insert into flow_sessions(id,snapshot_id,collected_at,last_seen,client,client_ip,channel,destination,bytes)
    values (?,1,?,?,?,?,?,'media.example.invalid',120)`);
  add.run("local-source", now, now, ip, ip, "Home Wi-Fi/LAN");
  add.run("profile-source", now, now, "inactive", ip, profile.channel);
  const local = selectors.getTrafficRowById("local-source");
  assert.equal(local.bytes, 120);
  assert.notEqual(local.client_key, "inactive");
  assert.notEqual(local.client_label, "Test/Inactive");
  assert.equal(selectors.getTrafficRowById("profile-source").client_key, "inactive");
});
