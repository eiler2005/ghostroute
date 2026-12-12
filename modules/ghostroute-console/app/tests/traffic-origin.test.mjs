import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { filterTrafficOrigin, readTrafficOrigin } from "../scripts/lib/traffic-origin.mjs";

const start = "2026-04-21T02:05:00Z";
const cutoff = Date.parse(start);
const old = "2026-04-21T05:00:00+0300";
const fresh = "2026-04-21T05:05:00+0300";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-origin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a missing directory opts out, while an incomplete or invalid reset fails closed", t => {
  const dir = fixture(t);
  const origin = path.join(dir, "traffic-origin");
  assert.equal(readTrafficOrigin(dir), null);
  fs.mkdirSync(origin);
  assert.throws(() => readTrafficOrigin(dir), /cutoff.txt/);
  const file = path.join(origin, "cutoff.txt");
  for (const bad of ["", "invalid", "2026-02-29T10:00:00Z", fresh, start.slice(0, -1), start + "\n" + start, start.replace("Z", ".000Z")]) {
    fs.writeFileSync(file, bad);
    assert.throws(() => readTrafficOrigin(dir), /cutoff.txt/);
  }
  fs.writeFileSync(file, start + "\n");
  assert.equal(readTrafficOrigin(dir), cutoff);
  const payload = { events: [{ ts: old }] };
  assert.equal(filterTrafficOrigin("live", payload, null), payload);
  assert.equal(filterTrafficOrigin("health", payload, cutoff), payload);
  for (const type of ["traffic_facts", "traffic_evidence", "traffic_summary"]) {
    const field = type === "traffic_summary" ? "from" : "start_ts_utc";
    assert.throws(() => filterTrafficOrigin(type, payload, cutoff), /origin/);
    assert.throws(() => filterTrafficOrigin(type, { window: { [field]: old } }, cutoff), /origin/);
    const valid = { window: { [field]: start } };
    assert.equal(filterTrafficOrigin(type, valid, cutoff), valid);
  }
});

test("router rollups use the start of each bucket and the timestamps of both status lines", () => {
  const rows = [
    { layer: "5min", window_start_msk: old },
    { layer: "5min", window_start_msk: fresh, bytes: 42 },
    { layer: "hourly", window_start_msk: "2026-04-21T05:00:00+0300" },
    { layer: "daily", window_start_msk: "2026-04-21T00:00:00+0300" },
    { layer: "weekly", window_start_msk: "2026-04-20T00:00:00+0300" },
    { layer: "monthly", window_start_msk: "2026-04-01T00:00:00+0300" },
    { layer: "hourly", window_start_msk: "2026-04-21T06:00:00+03:00", bytes: 11 },
    { layer: "daily", window_start_msk: "2026-04-22T00:00:00" },
  ];
  const collector_metrics = { status: old + "|ok|rows=10", dns_status: fresh + "|missing_source" };
  const payload = filterTrafficOrigin("router_rollups", {
    collector_metrics, traffic_totals: rows, traffic_destinations: rows, dns_rollups: rows,
  }, cutoff);
  for (const key of ["traffic_totals", "traffic_destinations", "dns_rollups"]) {
    assert.deepEqual(payload[key], [rows[1], rows[6]]);
  }
  assert.deepEqual(payload.collector_metrics, { status: "", dns_status: collector_metrics.dns_status });
});

test("live filters both arrays by original timestamp, retaining the source cursor even for an empty batch", () => {
  const events = [
    { ts: "2026-04-21T02:04:59.999Z", ts_precision: "millisecond" },
    { ts: start, ts_precision: "millisecond" },
    { ts: "2026-04-21T02:05:00.001Z", ts_precision: "second_ordered" },
    { ts: "2026-04-31T02:05:00Z" }, { ts: "invalid" }, {},
    { ts: "2026-04-21T02:05:01.000Z", ts_precision: "collector_time" },
  ];
  const cursor = { since: "previous", next: "last" };
  const input = { events, route_events: events, cursor };
  const result = filterTrafficOrigin("live", input, cutoff);
  assert.deepEqual(result, { events: events.slice(1, 3), route_events: events.slice(1, 3), cursor });
  assert.deepEqual(filterTrafficOrigin("live", input, cutoff + 1000), { events: [], route_events: [], cursor });
});

const dns = {
  source: { command: "dns-forensics-report", snapshot: "fixture.tsv" },
  window: { window_key: "2026-04-21T05", date_hdr: "Apr 21", window_from: "05:00:42", window_to: "05:59:58",
    snapshot_created: "2026-04-21T06:00:30+0300", total_queries: 17, client_count: 1 },
  queries: [{ domain: "old.invalid", count: 17, ts: "2026-04-21T06:00:30+0300", ts_confidence: "window" }],
  clients: [{ queries: 17 }], top_domains: [{ domain: "old.invalid" }], top_families: [{ count: 17 }], new_domains: [],
};

test("DNS windows are indivisible and start at window_from in the router timezone", () => {
  const first = Date.parse("2026-04-21T02:00:42Z");
  assert.equal(filterTrafficOrigin("dns", dns, first), dns);
  for (const boundary of [first + 1, cutoff, Date.parse("2026-04-22T00:00:00Z")]) {
    const result = filterTrafficOrigin("dns", dns, boundary);
    assert.deepEqual(result.window, { total_queries: 0, client_count: 0 });
    for (const key of ["queries", "clients", "top_domains", "top_families", "new_domains"]) assert.deepEqual(result[key], []);
  }
  for (const window of [{}, { ...dns.window, window_key: "invalid" }, { ...dns.window, window_from: "06:00:00" }]) {
    assert.deepEqual(filterTrafficOrigin("dns", { ...dns, window }, first).queries, []);
  }
});

test("local full and live collectors publish only filtered JSON, SQLite rows and the cursor", t => {
  const dir = fixture(t);
  fs.mkdirSync(path.join(dir, "traffic-origin"));
  const now = new Date().toISOString();
  const oldEvent = { event_type: "route.decision", event_id: "old", ts: old, destination: "old.invalid" };
  const reports = {
    "ghostroute-health-monitor/bin/channel-health-report": { channels: [] },
    "ghostroute-health-monitor/bin/router-health-report": { checks: [] },
    "ghostroute-health-monitor/bin/leak-check": {},
    "ghostroute-health-monitor/bin/live-check": { checks: [] },
    "dns-catalog-intelligence/bin/domain-report": {},
    "traffic-observatory/bin/traffic-summary": { totals: {}, window: { from: start } },
    "traffic-observatory/bin/traffic-facts": { schema_version: 3, collector_metrics: {}, clients: [],
      traffic_facts: [], attribution_gaps: [], coverage: {}, window: { start_ts_utc: start } },
    "traffic-observatory/bin/traffic-evidence": { flow_samples: [], window: { start_ts_utc: start } },
    "traffic-observatory/bin/traffic-rollup-export": {
      traffic_totals: [{ layer: "5min", window_start_msk: old, bytes: 99 }],
      traffic_destinations: [], dns_rollups: [], collector_metrics: {},
    },
    "dns-catalog-intelligence/bin/dns-forensics-report": dns,
    "traffic-observatory/bin/live-events-report": { events: [oldEvent], route_events: [oldEvent], cursor: { next: "last" } },
  };
  for (const [command, body] of Object.entries(reports)) {
    const file = path.join(dir, "modules", command);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { schema_version: 1, generated_at: now, source: { command }, ...body };
    fs.writeFileSync(file, "#!/bin/sh\ncat <<'JSON'\n" + JSON.stringify(payload) + "\nJSON\n", { mode: 0o700 });
  }
  const scripts = ["collect-once.mjs", "collect-live-once.mjs", "collect-light-once.mjs"];
  const run = script => spawnSync(process.execPath, [path.join(import.meta.dirname, "../scripts", script)], {
    env: { ...process.env, GHOSTROUTE_CONSOLE_DATA_DIR: dir, GHOSTROUTE_CONSOLE_REPO_ROOT: dir,
      GHOSTROUTE_COLLECTOR_MODE: "local", GHOSTROUTE_LIVE_COLLECTOR_MODE: "local" },
    encoding: "utf8", timeout: 15000,
  });
  for (const script of scripts) {
    const result = run(script);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cutoff.txt/);
    assert.equal(fs.existsSync(path.join(dir, "ghostroute.db")), false);
    assert.equal(fs.existsSync(path.join(dir, "snapshots")), false);
  }
  fs.writeFileSync(path.join(dir, "traffic-origin/cutoff.txt"), start);
  for (const script of scripts) {
    const result = run(script);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
  const db = new Database(path.join(dir, "ghostroute.db"), { readonly: true });
  try {
    assert.equal(db.prepare("select count(*) from collector_errors").pluck().get(), 0);
    const snapshots = db.prepare("select type, path, payload_json from snapshots where type in ('dns','live','router_rollups') order by type").all();
    assert.deepEqual(snapshots.map(row => row.type), ["dns", "live", "router_rollups"]);
    for (const row of snapshots) {
      assert.deepEqual(JSON.parse(fs.readFileSync(row.path, "utf8")), JSON.parse(row.payload_json));
      assert.doesNotMatch(row.payload_json, /old\.invalid|window_start_msk/);
    }
    for (const table of ["router_traffic_rollups", "normalized_dns", "events", "route_decisions"]) {
      assert.equal(db.prepare(`select count(*) from ${table}`).pluck().get(), 0);
    }
    assert.equal(db.prepare("select cursor from live_cursors").pluck().get(), "last");
  } finally { db.close(); }
});
