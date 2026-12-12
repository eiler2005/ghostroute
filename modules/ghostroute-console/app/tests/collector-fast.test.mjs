import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { mskWindowBounds } from "../src/lib/time/window.mjs";
import { ensureConsoleSchema, insertNormalizedSnapshot } from "../scripts/lib/normalize.mjs";
import { acquireSharedCollectorLock } from "../scripts/lib/collector-lock.mjs";

function fixture(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-collector-"));
  const db = new Database(path.join(dir, "ghostroute.db"));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.pragma("journal_mode = WAL");
  ensureConsoleSchema(db);
  const bin = path.join(dir, "modules/traffic-observatory/bin");
  fs.mkdirSync(bin, { recursive: true });
  const run = (kind, payload, expected = 0) => {
    const command = kind === "light" ? "traffic-summary" : "live-events-report";
    const body = { schema_version: 1, source: { command }, generated_at: new Date().toISOString(), ...payload };
    fs.writeFileSync(path.join(bin, command), "#!/bin/sh\ncat <<'JSON'\n" + JSON.stringify(body) + "\nJSON\n", { mode: 0o700 });
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "../scripts/collect-" + kind + "-once.mjs")], {
      env: {
        ...process.env, GHOSTROUTE_CONSOLE_DATA_DIR: dir, GHOSTROUTE_CONSOLE_REPO_ROOT: dir,
        GHOSTROUTE_LIGHT_COLLECTOR_MODE: "local", GHOSTROUTE_LIVE_COLLECTOR_MODE: "local",
        GHOSTROUTE_READ_MODEL_LIVE_DNS_LIMIT: "2", GHOSTROUTE_COLLECTOR_WRITER_LOCK_WAIT_SECONDS: "0",
        ...env,
      },
      encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, expected, result.stderr || result.error?.message);
  };
  return { db, dir, run };
}

test("short collectors publish summaries and live DNS without rebuilding or pruning prepared history", t => {
  const { db, dir, run } = fixture(t);
  const day = mskWindowBounds("today").startUtc;
  const old = "2001-01-01T00:00:00.000Z";
  fs.mkdirSync(path.join(dir, "snapshots"));
  const archived = type => path.join(dir, "snapshots", type + "-expired.json");
  for (const type of ["traffic_facts", "traffic_summary", "live"]) {
    fs.writeFileSync(archived(type), "{}");
    fs.utimesSync(archived(type), new Date(old), new Date(old));
  }
  db.prepare(`insert into traffic_window_snapshots(kind,window,traffic_class,window_start_utc,window_end_utc,
    source_version,computed_at_utc,payload_json) values('clients','today','all',?,?,'full',?,?)`)
    .run(day, day, day, JSON.stringify({ rows: [{ id: "fixture", total_bytes: 987 }] }));
  db.prepare("insert into hourly_traffic values(?,'Direct',987,1,1,?)").run(old, old);
  db.prepare("insert into dns_query_log(id,collected_at,domain) values('dns:n:1',?,'preserve.invalid')").run(day);
  db.prepare("insert into normalized_catalog(snapshot_id,collected_at,domain,entry_type,raw_json) values(1,?,'*.test.invalid','managed','{}')").run(day);
  db.prepare("insert into events(snapshot_id,event_type,occurred_at,evidence_json) values(1,'old',?,'{}')").run(old);
  db.prepare("insert into normalized_devices(snapshot_id,snapshot_type,collected_at,device_id,label,raw_json) values(1,'traffic_summary',?,'old','Old','{}')").run(old);
  for (const table of ["hourly_traffic", "traffic_window_snapshots", "client_traffic_5min", "flow_sessions"]) {
    db.exec(`create trigger preserve_${table} before delete on ${table} begin select raise(abort,'unexpected rebuild'); end`);
  }
  const rows = sql => db.prepare(sql).pluck().all();
  const summary = page => JSON.parse(db.prepare("select payload_json from console_page_summaries where page=?").pluck().get(page));
  const light = bytes => ({
    totals: { client_observed_bytes: bytes }, devices: [{ id: "fixture", label: "Fixture", total_bytes: bytes }],
  });
  run("light", light(100));
  assert.equal(fs.existsSync(archived("traffic_summary")), false);
  assert.equal(fs.existsSync(archived("live")), true);
  assert.deepEqual(rows("select device_key from device_inventory"), ["fixture"]);
  db.prepare("update device_inventory set top_domains_json=?").run(JSON.stringify([{ domain: "kept.invalid", bytes: 42 }]));
  run("light", light(120));
  assert.deepEqual(rows("select device_key from device_inventory"), ["fixture"]);
  assert.deepEqual(JSON.parse(rows("select top_domains_json from device_inventory")[0]), [{ domain: "kept.invalid", bytes: 42 }]);
  const event = i => ({ event_id: String(i), event_type: "dns.query", client: "fixture",
    dns_qname: "d" + i + ".test.invalid", event_ts_utc: day });
  run("live", { events: [event(1), event(2)], cursor: { next: "two" } });
  run("live", { events: [event(2), event(3)], cursor: { next: "three" } });
  assert.equal(fs.existsSync(archived("live")), false);
  assert.equal(fs.existsSync(archived("traffic_facts")), true);
  assert.deepEqual(rows("select domain from dns_query_log order by domain"), ["d2.test.invalid", "d3.test.invalid", "preserve.invalid"]);
  assert.deepEqual(rows("select distinct catalog_status from dns_query_log where id glob 'dns:e:*'"), ["managed"]);
  assert.deepEqual(rows("select cursor from live_cursors"), ["three"]);
  assert.deepEqual(rows("select count(*) from events"), [3]);
  assert.deepEqual(rows("select source_version from traffic_window_snapshots"), ["full"]);
  assert.deepEqual(rows("select bytes from hourly_traffic"), [987]);
  assert.deepEqual(rows("select count(*) from read_model_state where model='flow_sessions'"), [0]);
  assert.equal(summary("mobile_home").clients[0].total_bytes, 987);
  assert.ok(summary("mobile_home").live.length > 0);
  for (const page of ["mobile_home", "health_mobile", "health_shell", "live_mobile"]) {
    assert.equal(summary(page).totals.observedBytes, 120);
  }
  assert.deepEqual(rows("select count(*) from normalized_devices where device_id='old'"), [0]);
});

test("compact collectors enforce source-specific limits even between full passes", t => {
  const { db, run } = fixture(t, {
    GHOSTROUTE_TRAFFIC_RETENTION_DAYS: "14", GHOSTROUTE_LIVE_RAW_RETENTION_HOURS: "72",
    GHOSTROUTE_RAW_RETENTION_DAYS: "7",
  });
  const ago = hours => new Date(Date.now() - hours * 3600000).toISOString();
  const snapshot = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'fixture','','{}')");
  for (const [type, hours] of [["live", 7], ["traffic_summary", 25], ["traffic_facts", 25]]) snapshot.run(type, ago(hours));
  db.prepare("insert into events(snapshot_id,event_type,occurred_at,evidence_json) values(1,'old',?,'{}')").run(ago(49));
  run("light", { totals: {}, devices: [] });
  run("live", { events: [], cursor: { next: "new" } });
  assert.deepEqual(db.prepare("select type from snapshots where source='fixture'").pluck().all(), ["traffic_facts"]);
  assert.equal(db.prepare("select count(*) from events").pluck().get(), 0);
  assert.equal(db.prepare("select count(*) from sqlite_master where name='traffic_maintenance'").pluck().get(), 0);
});

test("quick polls skip a busy writer and never publish their cursor or errors through a second connection", t => {
  const { db, dir, run } = fixture(t);
  const release = acquireSharedCollectorLock(dir, "fixture", 0);
  try {
    run("live", { events: [], cursor: { next: "skip" } }, 75);
    run("light", { totals: {}, devices: [] }, 75);
    run("live", { events: null }, 1);
    for (const table of ["collector_errors", "live_cursors", "snapshots"]) {
      assert.equal(db.prepare(`select count(*) from ${table}`).pluck().get(), 0);
    }
    assert.deepEqual(fs.readdirSync(path.join(dir, "snapshots")), []);
  } finally { release(); }
});

test("live DNS reads use bounded event and catalog indexes", t => {
  const { db } = fixture(t);
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = sql => {
    if (/from events e where id in|select domain, entry_type from normalized_catalog/i.test(sql)) {
      const bindings = sql.includes("from events e") ? ["", 2] : ["test.invalid"];
      plans.push(...prepare("explain query plan " + sql).all(...bindings).map(row => row.detail));
    }
    return prepare(sql);
  };
  insertNormalizedSnapshot(db, {
    type: "live", file: "fixture", command: "fixture", collectedAt: new Date().toISOString(),
    payload: { events: [{ event_id: "dns", event_type: "dns.query", dns_qname: "test.invalid" }] },
  });
  assert.ok(plans.some(plan => /SEARCH .*idx_events_live_dns/.test(plan)), JSON.stringify(plans));
  assert.ok(plans.some(plan => /SEARCH .*idx_catalog_domain_time/.test(plan)), JSON.stringify(plans));
  assert.ok(!plans.some(plan => /SCAN (e\b|events|normalized_catalog)/.test(plan)), JSON.stringify(plans));
});

test("a compact summary failure rolls back events, cursor, snapshot and DNS together", t => {
  const { db } = fixture(t);
  const publish = id => insertNormalizedSnapshot(db, {
    type: "live", file: "fixture", command: "fixture", collectedAt: new Date().toISOString(),
    payload: { cursor: { next: id }, events: [{ event_id: id, event_type: "dns.query", dns_qname: "test.invalid" }] },
  });
  publish("one");
  db.exec("create trigger reject before insert on console_page_summaries begin select raise(abort,'summary failure'); end");
  assert.throws(() => publish("two"), /summary failure/);
  assert.equal(db.prepare("select cursor from live_cursors").pluck().get(), "one");
  for (const table of ["events", "snapshots", "dns_query_log"]) {
    assert.equal(db.prepare(`select count(*) from ${table}`).pluck().get(), 1);
  }
});
