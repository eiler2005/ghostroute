import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema, insertNormalizedSnapshot, normalizeSnapshot, pruneOperationalTables, rebuildPreparedWindows } from "../scripts/lib/normalize.mjs";
import { filterTrafficOrigin } from "../scripts/lib/traffic-origin.mjs";
import { validateSnapshotPayload } from "../scripts/lib/snapshot-contracts.mjs";

const source = path.resolve(import.meta.dirname, "../../../traffic-observatory");
const cutoff = "2026-01-01T00:00:00Z";
const now = new Date().toISOString();
const evidence = {
  schema_version: 1, source: { command: "traffic-evidence" }, generated_at: now,
  window: { start_ts_utc: cutoff }, flow_samples: [{
    sample_id: "fixture", ts: now, client_ip: "192.0.2.1", remote_ip: "198.51.100.10",
    total_bytes: 42, connections: 1, route: "Direct",
  }],
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-combined-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const moduleDir = path.join(dir, "modules/traffic-observatory");
  fs.mkdirSync(path.join(moduleDir, "lib"), { recursive: true });
  fs.copyFileSync(path.join(source, "lib/traffic_measurements.rb"), path.join(moduleDir, "lib/traffic_measurements.rb"));
  fs.mkdirSync(path.join(dir, "traffic-origin"));
  fs.writeFileSync(path.join(dir, "traffic-origin/cutoff.txt"), cutoff);
  const reports = {
    "ghostroute-health-monitor/bin/channel-health-report": { channels: [] },
    "ghostroute-health-monitor/bin/router-health-report": { checks: [] },
    "ghostroute-health-monitor/bin/leak-check": {},
    "ghostroute-health-monitor/bin/live-check": { checks: [] },
    "dns-catalog-intelligence/bin/domain-report": {},
    "dns-catalog-intelligence/bin/dns-forensics-report": { queries: [] },
    "traffic-observatory/bin/traffic-summary": { source: { command: "traffic-summary", period: "today" },
      totals: { client_observed_bytes: 42 }, window: { from: cutoff } },
    "traffic-observatory/bin/traffic-rollup-export": {
      traffic_totals: [], traffic_destinations: [], dns_rollups: [], collector_metrics: {},
    },
    "traffic-observatory/bin/traffic-evidence": evidence,
    "traffic-observatory/bin/traffic-report": {},
  };
  for (const [command, body] of Object.entries(reports)) {
    const file = path.join(dir, "modules", command);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { schema_version: 1, generated_at: now, source: { command }, ...body };
    fs.writeFileSync(file, '#!/bin/sh\necho "${0##*/}" >> "$CALLS"\ncat <<\'JSON\'\n' + JSON.stringify(payload) + "\nJSON\n", { mode: 0o700 });
  }
  const facts = path.join(moduleDir, "bin/traffic-facts");
  fs.copyFileSync(path.join(source, "bin/traffic-facts"), facts);
  const calls = path.join(dir, "calls");
  const env = {
    PATH: process.env.PATH, CALLS: calls, GHOSTROUTE_CONSOLE_DATA_DIR: dir,
    GHOSTROUTE_CONSOLE_REPO_ROOT: dir, GHOSTROUTE_COLLECTOR_MODE: "local",
  };
  let log;
  const run = (combined, expectedStatus = 0) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "../scripts/collect-once.mjs")], {
      env: combined ? { ...env, GHOSTROUTE_COMBINED_TRAFFIC: "1" } : env, encoding: "utf8", timeout: 15000,
    });
    log = result.stdout + result.stderr;
    assert.equal(result.status, expectedStatus, result.stderr || result.error?.message);
    const db = new Database(path.join(dir, "ghostroute.db"), { readonly: true });
    t.after(() => db.close());
    return db;
  };
  const polls = () => fs.readFileSync(calls, "utf8").trim().split("\n").filter(name => ["traffic-evidence", "traffic-report", "traffic-facts"].includes(name));
  return { dir, facts, env, run, polls, log: () => log };
}

// Record actual execFileSync options without allocating a large report or waiting for a timeout.
function recordLimits(dir, env) {
  const hook = path.join(dir, "record-limits.cjs");
  fs.writeFileSync(hook, `
    const cp = require("node:child_process");
    const path = require("node:path");
    const exec = cp.execFileSync;
    cp.execFileSync = (command, args, options) => {
      const { maxBuffer, timeout } = options;
      const file = path.join(__dirname, path.basename(command) + ".limits");
      require("node:fs").writeFileSync(file, JSON.stringify({ maxBuffer, timeout }));
      return exec(command, args, options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = `--require="${hook}"`;
  return command => JSON.parse(fs.readFileSync(path.join(dir, path.basename(command) + ".limits"), "utf8"));
}

function assertPublishedTraffic(db) {
  const rows = db.prepare("select type, path, payload_json from snapshots where type in ('traffic_evidence','traffic_facts') order by id").all();
  assert.deepEqual(rows.map(row => row.type), ["traffic_evidence", "traffic_facts"]);
  const [raw, facts] = rows.map(row => {
    const payload = JSON.parse(row.payload_json);
    assert.deepEqual(JSON.parse(fs.readFileSync(row.path, "utf8")), payload);
    return payload;
  });
  assert.deepEqual(raw, evidence);
  assert.equal(facts.schema_version, 3);
  assert.equal(facts.source.source_report, "traffic-evidence");
  assert.equal(facts.generated_at, raw.generated_at);
  assert.equal(facts.traffic_facts[0].bytes, 42);
  assert.equal("traffic_evidence" in facts, false);
}

for (const combined of [true, false]) {
  test(`full collector preserves separate evidence and facts snapshots (combined=${combined})`, t => {
    const { dir, env, facts: command, run, polls } = fixture(t);
    const limits = recordLimits(dir, env);
    const db = run(combined);
    assert.deepEqual(limits(command), { maxBuffer: (combined ? 256 : 128) * 1024 * 1024, timeout: combined ? 240000 : 120000 });
    assert.deepEqual(limits("traffic-summary"), { maxBuffer: 128 * 1024 * 1024, timeout: 120000 });
    assert.deepEqual(polls(), combined ? ["traffic-evidence"] : ["traffic-evidence", "traffic-evidence"]);
    const calls = fs.readFileSync(env.CALLS, "utf8").trim().split("\n");
    assert.equal(calls.at(-1), combined ? "traffic-evidence" : "dns-forensics-report");
    assert.deepEqual(db.prepare("select type from snapshots order by id").pluck().all(), [
      "channel_health", "traffic_summary", "router_rollups", "traffic_evidence", "traffic_facts",
      "health", "deploy_gate", "leaks", "domains", "dns",
    ]);
    assert.deepEqual(db.prepare("select ok_count, error_count from collector_runs").get(), { ok_count: 10, error_count: 0 });
    const health = JSON.parse(db.prepare("select payload_json from snapshots where type='health'").pluck().get());
    assert.deepEqual(health.traffic_summary_ref, { type: "traffic_summary", generated_at: now });
    assert.equal(calls.filter(name => name === "traffic-summary").length, 1);
    assertPublishedTraffic(db);
  });
}

test("a missing summary never suppresses health checks or triggers another traffic read", t => {
  const { dir, run, polls } = fixture(t);
  fs.writeFileSync(path.join(dir, "modules/traffic-observatory/bin/traffic-summary"), "#!/bin/sh\nexit 1\n");
  fs.writeFileSync(path.join(dir, "modules/ghostroute-health-monitor/bin/router-health-report"),
    '#!/bin/sh\n[ "$*" = "--json --health-only" ] || exit 1\necho \'' +
    JSON.stringify({ schema_version: 1, source: { command: "router-health-report" }, generated_at: now,
      checks: [{ status: "CRIT" }] }) + "'\n");
  const db = run(true);
  const health = JSON.parse(db.prepare("select payload_json from snapshots where type='health'").pluck().get());
  assert.equal(health.traffic_summary_ref, null);
  assert.equal(health.checks[0].status, "CRIT");
  assert.deepEqual(polls(), ["traffic-evidence"]);
  assert.deepEqual(db.prepare("select type from collector_errors").pluck().all(), ["traffic_summary"]);
});

for (const [label, time, checked, valid] of [
  ["the previous Moscow day", "20:59:59", "21:00:00", false],
  ["exactly ten minutes old", "10:00:00", "10:10:00", true],
  ["over ten minutes old", "10:00:00", "10:10:01", false],
  ["from the future", "10:00:01", "10:00:00", false],
]) {
  test("health reference when the summary is " + label, t => {
    const { dir, run } = fixture(t);
    const stamp = clock => "2026-10-12T" + clock + "Z";
    const changeTime = (file, clock) => {
      const report = path.join(dir, "modules", file);
      fs.writeFileSync(report, fs.readFileSync(report, "utf8").replace(now, stamp(clock)));
    };
    changeTime("traffic-observatory/bin/traffic-summary", time);
    changeTime("ghostroute-health-monitor/bin/router-health-report", checked);
    const db = run(true);
    const row = db.prepare("select payload_json from snapshots where type='health'").pluck().get();
    assert.deepEqual(JSON.parse(row).traffic_summary_ref, valid ? { type: "traffic_summary", generated_at: stamp(time) } : null);
  });
}

test("combined collection records a failed health check and still publishes one traffic pair", t => {
  const { dir, env, run, polls } = fixture(t);
  const script = path.join(dir, "modules/ghostroute-health-monitor/bin/router-health-report");
  fs.writeFileSync(script, '#!/bin/sh\necho "${0##*/}" >> "$CALLS"\nexit 1\n');
  const db = run(true);
  assert.deepEqual(polls(), ["traffic-evidence"]);
  const calls = fs.readFileSync(env.CALLS, "utf8").trim().split("\n");
  assert.equal(calls.filter(name => name === "router-health-report").length, 2);
  assert.equal(calls.at(-1), "traffic-evidence");
  assert.deepEqual(db.prepare("select ok_count, error_count from collector_runs").get(), { ok_count: 9, error_count: 1 });
  assert.deepEqual(db.prepare("select type from collector_errors").pluck().all(), ["health"]);
  assert.equal(db.prepare("select count(*) from snapshots where type = 'health'").pluck().get(), 0);
  assertPublishedTraffic(db);
});

test("combined collection honors explicit limits and hides failed command arguments and output", t => {
  const { dir, env, facts, run, log } = fixture(t);
  const limits = recordLimits(dir, env);
  env.GHOSTROUTE_COLLECT_MAX_BUFFER_BYTES = "2097152";
  env.GHOSTROUTE_COLLECT_COMMAND_TIMEOUT_MS = "42000";
  fs.writeFileSync(facts, "#!/bin/sh\necho fixture-private-stdout\necho fixture-private-stderr >&2\nexit 3\n");
  const db = run(true, 1);
  assert.deepEqual(limits(facts), { maxBuffer: 2097152, timeout: 42000 });
  assert.doesNotMatch(log(), /fixture-private|--with-evidence|Command failed/);
  assert.match(log(), /Combined traffic command failed/);
  assert.deepEqual(db.prepare("select message, output_sample from collector_errors").all(), [
    { message: "Combined traffic command failed", output_sample: "" },
    { message: "Combined traffic command failed", output_sample: "" },
  ]);
});

function midnightReport(t, collected) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-midnight-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = "2026-05-31T20:51:00", late = "2026-05-31T20:56:00", fresh = "2026-05-31T21:01:00";
  const line = (ts, up) => [
    ts + "+0000", "192.0.2.9", "198.51.100.10", "443", "tcp", "Direct", up, 10, up + 10, 1,
    "conntrack_connection_delta", "observed_delta", "ip", "ok", "", "", "", "", "", "",
    ...(ts === late ? [Date.parse(ts + "Z") / 1000 - 20, "prior.example.invalid", "dns_answer",
      Date.parse(ts + "Z") / 1000 - 22, "0123456789abcdef"] : []),
    "i1:" + (Date.parse(ts + "Z") / 1000 - 300) + ":1",
  ].join("|");
  fs.writeFileSync(path.join(dir, "lan-flow-facts.tsv"), [line(first, 1), line(late, 2), line(fresh, 3)].join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "lan-flow-facts.status"),
    fresh + "+0000|ok|reason=sampled|rows=1|facts=1|duration_ms=1|acct=1|input_capped=0|dropped_groups=0|dropped_bytes=0|source=conntrack|complete_polls=" +
    first + "+0000/1," + late + "+0000/1\n");
  const run = spawnSync(path.join(source, "bin/traffic-facts"), ["--json", "today", "--with-evidence"], {
    encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: dir, GHOSTROUTE_TRAFFIC_STATE_DIR: dir,
      GHOSTROUTE_TRAFFIC_WINDOW_NOW: collected, GHOSTROUTE_TRAFFIC_WINDOW_TZ: "Europe/Moscow",
      GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN: "0", GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE: "0",
      GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const { traffic_evidence, ...payload } = JSON.parse(run.stdout);
  payload.generated_at = collected;
  validateSnapshotPayload("traffic_facts", payload);
  return { payload, traffic_evidence, first, late };
}

test("a single combined read repairs the last poll across day, week and month without changing today", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const collected = "2026-05-31T21:20:00.000Z";
  const { payload, traffic_evidence, first, late } = midnightReport(t, collected);
  assert.deepEqual(traffic_evidence.flow_samples.map(row => row.total_bytes), [13]);
  assert.deepEqual(payload.traffic_facts.map(row => row.bytes), [13]);
  assert.deepEqual(payload.previous_day.traffic_facts.map(row => row.bytes), [11, 12]);
  assert.equal(payload.dns_links.length, 0);
  assert.equal(payload.previous_day.dns_links.length, 1);
  const clipped = filterTrafficOrigin("traffic_facts", payload, Date.parse(late + "Z"));
  assert.equal(clipped.previous_day, undefined);
  assert.deepEqual(clipped.traffic_facts, payload.traffic_facts);

  const saved = { ...payload.previous_day.traffic_facts[0], destination: "saved.example.invalid", destination_kind: "domain" };
  normalizeSnapshot(db, 1, "traffic_facts", first + ".000Z", { traffic_facts: [saved] });
  rebuildPreparedWindows(db, "2026-05-31T20:55:58.000Z");
  normalizeSnapshot(db, 2, "traffic_facts", collected, payload);
  db.prepare(`insert into aggregate_state(model, window_key, built_until_utc, status, updated_at_utc)
    values ('client_traffic_midnight','2026-01-01T20:56:00.000Z',?,'pending',?)`).run(collected, collected);
  normalizeSnapshot(db, 3, "traffic_facts", "2026-05-31T21:48:00.000Z", payload);
  const check = () => {
    assert.equal(db.prepare("select count(*) from aggregate_state where model='client_traffic_midnight'").pluck().get(), 0);
    assert.equal(db.prepare("select count(*) from traffic_facts").pluck().get(), 3);
    assert.equal(db.prepare("select destination from traffic_facts where fact_id=?").pluck().get(saved.fact_id), saved.destination);
    assert.deepEqual(db.prepare("select domain from traffic_dns_links").pluck().all(), ["prior.example.invalid"]);
    for (const [table, key] of [["daily", "day"], ["weekly", "week"], ["monthly", "month"]]) {
      const sums = db.prepare(`select sum(bytes) from client_traffic_${table} group by ${key}_start_utc order by ${key}_start_utc`).pluck().all();
      assert.deepEqual(sums, [23, 13], table);
    }
  };
  rebuildPreparedWindows(db, "2026-05-31T22:01:00.000Z");
  check();
  normalizeSnapshot(db, 3, "traffic_facts", "2026-05-31T21:48:00.000Z", payload);
  rebuildPreparedWindows(db, "2026-05-31T22:10:00.000Z");
  check();
});

function checkMidnightRebuild(t, before, finish, firstTotal) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const { payload } = midnightReport(t, before);
  assert.deepEqual(payload.traffic_facts.map(row => row.bytes), [11, 12]);
  const next = midnightReport(t, "2026-05-31T21:20:00.000Z").payload;
  const publish = report => insertNormalizedSnapshot(db, {
    type: "traffic_facts", collectedAt: report.generated_at, command: "fixture", file: "fixture.json", payload: report,
  });
  const id = publish(payload);
  const totals = () => db.prepare("select sum(bytes) from client_traffic_daily group by day_start_utc order by day_start_utc").pluck().all();
  pruneOperationalTables(db, finish);
  rebuildPreparedWindows(db, finish);
  assert.deepEqual(totals(), [firstTotal]);
  // The next handoff sees both timestamps already occupied. Neither a new
  // publication nor a replay can add the bytes a second time.
  publish(next);
  rebuildPreparedWindows(db, "2026-05-31T21:21:00.000Z");
  assert.deepEqual(totals(), [23, 13]);
  normalizeSnapshot(db, id, "traffic_facts", before, payload);
  rebuildPreparedWindows(db, "2026-05-31T21:22:00.000Z");
  assert.deepEqual(totals(), [23, 13]);
  assert.equal(db.prepare("select count(*) from traffic_facts").pluck().get(), 3);
}

test("a daily read committed before midnight can finish rebuilding after midnight", t => {
  checkMidnightRebuild(t, "2026-05-31T20:58:40.000Z", "2026-05-31T21:00:45.000Z", 23);
});

test("an early rebuild at the last poll timestamp leaves the poll pending across midnight", t => {
  checkMidnightRebuild(t, "2026-05-31T20:55:50.000Z", "2026-05-31T20:56:00.000Z", 11);
});

test("combined facts refuse a legacy source before running the report", t => {
  const { facts, env } = fixture(t);
  const result = spawnSync(facts, ["--with-evidence", "--json"], {
    env: { ...env, GHOSTROUTE_TRAFFIC_FACTS_SOURCE: "report" }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires the traffic-evidence source/);
  assert.equal(fs.existsSync(env.CALLS), false);
});

for (const [reason, override] of Object.entries({
  "malformed JSON": null,
  "missing evidence": { traffic_evidence: undefined },
  "invalid facts": { traffic_facts: null },
  "stale evidence": { traffic_evidence: { ...evidence, window: { start_ts_utc: "2000-01-01T00:00:00Z" } } },
  "stale facts": { window: { start_ts_utc: "2000-01-01T00:00:00Z" } },
})) {
  test(`combined collector rejects both halves without another poll on ${reason}`, t => {
    const { dir, facts, run, polls } = fixture(t);
    const payload = {
      schema_version: 3, source: { command: "traffic-facts", source_report: "traffic-evidence" },
      generated_at: now, window: evidence.window, traffic_evidence: evidence,
      collector_metrics: {}, clients: [], traffic_facts: [], attribution_gaps: [], coverage: {}, ...override,
    };
    const body = override === null ? "{truncated" : JSON.stringify(payload);
    fs.writeFileSync(facts, '#!/bin/sh\necho traffic-facts >> "$CALLS"\ncat <<\'JSON\'\n' + body + "\nJSON\n");
    const db = run(true, 1);
    assert.deepEqual(polls(), ["traffic-facts"]);
    assert.deepEqual(db.prepare("select type from collector_errors order by id").pluck().all(), ["traffic_evidence", "traffic_facts"]);
    assert.equal(db.prepare("select count(*) from snapshots where type in ('traffic_evidence','traffic_facts')").pluck().get(), 0);
    assert.equal(fs.readdirSync(path.join(dir, "snapshots")).some(file => /^traffic_(facts|evidence)-/.test(file)), false);
  });
}
