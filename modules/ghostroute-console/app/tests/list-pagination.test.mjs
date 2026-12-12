import test from "node:test";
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
    return next(/^\.\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
  },
});
const { getDb } = await import("../src/lib/server/store.ts");
const selectors = await import("../src/lib/server/selectors.ts");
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

test("Live count and final page stay scoped across the retained streams", () => {
  const now = new Date().toISOString();
  db.exec("delete from events; delete from route_decisions");
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 50000)
    insert into events(event_type,occurred_at,client,destination)
    select 'fixture', ?, 'Test/Home Laptop',
      case when n % 2 = 0 then 'ocsp.apple.com' else 'fixture.icloud.com' end from seq`).run(now);
  db.exec(`insert into route_decisions(occurred_at,client,destination)
    select occurred_at,client,destination from events order by id limit 5000`);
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
