import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { mskWindowBounds } from "../src/lib/time/window.mjs";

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
    "traffic-observatory/bin/traffic-summary": { totals: {}, window: { from: cutoff } },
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

test("full collector retries an invalid Moscow close and imports the missing tail just once", t => {
  const { dir, run, log } = fixture(t);
  const end = Date.parse(mskWindowBounds("today", now).startUtc);
  const iso = offset => new Date(end + offset).toISOString();
  // Give the synthetic collector an earlier cutoff and a pre-midnight snapshot.
  fs.writeFileSync(path.join(dir, "traffic-origin/cutoff.txt"), "2020-01-01T00:00:00Z");
  run(true);
  const writer = new Database(path.join(dir, "ghostroute.db"));
  writer.prepare("update snapshots set collected_at=? where type='traffic_facts'").run(iso(-600000));
  writer.close();

  const failed = run(true, 1);
  assert.match(log(), /Previous-day traffic validation failed/);
  const count = (db, type) => db.prepare("select count(*) from snapshots where type=?").pluck().get(type);
  assert.equal(count(failed, "traffic_facts_close"), 0);
  assert.equal(failed.prepare("select error_count from collector_runs order by id desc limit 1").pluck().get(), 1);
  assert.equal(count(failed, "traffic_facts"), 2);

  const prior = { ...evidence, window: { period: "yesterday", start_ts_utc: iso(-86400000), end_ts_utc: iso(0) },
    flow_samples: [{ ...evidence.flow_samples[0], sample_id: "tail", ts: iso(-60000), total_bytes: 73 }] };
  const file = path.join(dir, "modules/traffic-observatory/bin/traffic-evidence");
  const script = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, script.replace("#!/bin/sh\n", `#!/bin/sh
if [ "$2" = yesterday ]; then
cat <<'JSON'
${JSON.stringify(prior)}
JSON
exit 0
fi
`));
  for (const combined of [true, false]) {
    const db = run(combined);
    assert.equal(count(db, "traffic_facts_close"), 1);
    assert.equal(db.prepare("select count(*) from traffic_facts where bytes=73").pluck().get(), 1);
  }
});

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

for (const combined of [true, false]) {
  test(`full collector preserves separate evidence and facts snapshots (combined=${combined})`, t => {
    const { dir, env, facts: command, run, polls } = fixture(t);
    const limits = recordLimits(dir, env);
    const db = run(combined);
    assert.deepEqual(limits(command), { maxBuffer: (combined ? 256 : 128) * 1024 * 1024, timeout: combined ? 240000 : 120000 });
    assert.deepEqual(limits("traffic-summary"), { maxBuffer: 128 * 1024 * 1024, timeout: 120000 });
    assert.deepEqual(polls(), combined ? ["traffic-evidence"] : ["traffic-evidence", "traffic-evidence"]);
    assert.deepEqual(db.prepare("select ok_count, error_count from collector_runs").get(), { ok_count: 10, error_count: 0 });
    const rows = db.prepare("select type, path, payload_json from snapshots where type in ('traffic_evidence','traffic_facts') order by id").all();
    assert.deepEqual(rows.map(row => row.type), ["traffic_evidence", "traffic_facts"]);
    const [raw, facts] = rows.map(row => {
      const payload = JSON.parse(row.payload_json);
      assert.deepEqual(JSON.parse(fs.readFileSync(row.path, "utf8")), payload);
      return payload;
    });
    assert.deepEqual(raw, evidence);
    assert.equal(facts.schema_version, 3);
    assert.equal(facts.traffic_facts[0].bytes, 42);
    assert.equal("traffic_evidence" in facts, false);
  });
}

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
