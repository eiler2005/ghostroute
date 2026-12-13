import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema, insertNormalizedSnapshot } from "../scripts/lib/normalize.mjs";
import { trafficCoverageHistory } from "../scripts/traffic-coverage-history.mjs";

const now = Date.parse("2026-03-16T21:16:00.000Z"); // Tuesday in Moscow.
const monday = "2026-03-15T21:00:00.000Z";
const tuesday = "2026-03-16T21:00:00.000Z";
const host = "a.googlevideo.com";
const ip = "198.51.100.10";

function flow(id, ts, bytes, overrides = {}) {
  const sample = {
    sample_id: "sample-" + id, ts, source: "conntrack_connection_delta", status: "ok",
    client_ip: "192.0.2.1", remote_ip: ip, proto: "tcp", remote_port: "443",
    connections: 1, total_bytes: bytes, out_bytes: 0, in_bytes: bytes,
  };
  return {
    fact_id: "fact-" + id, sample_id: sample.sample_id, event_ts_utc: ts,
    client_ip: sample.client_ip, client_key: "private-fixture", channel: "Home Wi-Fi/LAN",
    protocol: sample.proto, destination_port: sample.remote_port, connections: 1,
    bytes, bytes_up: 0, bytes_down: bytes, direct_bytes: bytes, via_vps_bytes: 0, unknown_bytes: 0,
    route: "Direct", traffic_class: "client", measurement_role: "detail", byte_confidence: "observed",
    evidence_level: "flow_sample", allocation_basis: "observed_delta", sources: ["traffic-evidence", sample.source],
    destination_ip: ip, destination: ip, destination_kind: "ip", destination_confidence: "ip_only",
    dns_status: "no_match", dns_link_confidence: "no_dns_match", evidence_json: JSON.stringify({ sample }),
    ...overrides,
  };
}

function dns(domain) {
  return {
    destination: domain, destination_kind: "domain", destination_confidence: "dns_high",
    dns_status: "exact", dns_link_confidence: "high", dns_qname: domain,
    dns_answer_ip: ip, dns_link_id: "link-" + domain, dns_ts_source: "source_seconds",
  };
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "console-coverage-"));
  const prior = process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = dir;
  const filename = join(dir, "ghostroute.db");
  const db = new Database(filename);
  t.after(() => {
    if (db.open) db.close();
    if (prior === undefined) delete process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
    else process.env.GHOSTROUTE_CONSOLE_DATA_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  ensureConsoleSchema(db);
  let step = 0;
  function ingest(...traffic_facts) {
    insertNormalizedSnapshot(db, {
      type: "traffic_facts", command: "fixture", file: "fixture", collectedAt: new Date(now + ++step).toISOString(),
      payload: { schema_version: 3, traffic_facts },
    });
  }
  return { db, dir, filename, ingest };
}

test("MSK days and weeks weight each retained flow by bytes, including replayed detail only once", t => {
  const { db, filename, ingest } = fixture(t);
  const original = flow("named", monday, 90, dns(host));
  const event = flow("host", monday, 200, {
    destination: host, destination_kind: "domain", destination_confidence: "connection_host", connection_host: host,
  });
  event.sources[1] = "conntrack_event_delta";
  const proof = JSON.parse(event.evidence_json);
  proof.sample.source = event.sources[1];
  event.evidence_json = JSON.stringify(proof);
  ingest(
    flow("sunday", "2026-03-15T20:59:59.000Z", 50),
    original, event,
    flow("tuesday", tuesday, 100, { ...dns(host), measurement_role: "volume" }),
    flow("other", monday, 210, dns("unknown.example.invalid")),
    flow("shared", monday, 50, { dns_status: "shared", dns_candidate_domains: [host, "b.googlevideo.com"] }),
    flow("unknown", monday, 350),
    flow("counter", monday, 9000, { evidence_level: "device_counter" }),
    flow("future", "2026-03-16T21:16:01.000Z", 9000),
    flow("old", "2026-03-08T20:59:59.000Z", 9000),
  );
  ingest(flow("named", monday, 90));
  db.close();
  const before = readFileSync(filename);
  const history = trafficCoverageHistory(filename, now);
  assert.deepEqual(readFileSync(filename), before);
  assert.equal(history.diagnosticOnly, true);
  assert.equal(history.timeZone, "Europe/Moscow");
  assert.deepEqual(history.weekly.map(w => [w.start, w.flowBytes]), [["2026-03-09", 50], ["2026-03-16", 1000]]);
  const [previous, week] = history.weekly;
  assert.equal(previous.current, false);
  assert.equal(previous.missingSlots, 2015);
  assert.equal(week.samples, 6);
  assert.equal(week.observedSlots, 2);
  assert.equal(week.missingSlots, 289);
  assert.equal(week.status, "partial");
  assert.equal(week.dnsPct, 40);
  assert.equal(week.identifiedPct, 60);
  assert.equal(week.connectionHostBytes, 200);
  assert.equal(week.consensusBytes, 50);
  assert.equal(week.appsOfNamedPct, 47.5);
  assert.equal(week.appsOfIdentifiedPct, 65);
  assert.equal(week.appsOfAllPct, 44);
  assert.equal(history.daily.at(-2).flowBytes, 900);
  assert.equal(history.daily.at(-1).dnsPct, 100);
  assert.doesNotMatch(JSON.stringify(history), /googlevideo|private-fixture|sample-|fact-|198\.51\.100|unknown\.example/);
});

test("zero bytes, absent polls, unusable evidence and the open five-minute slot stay distinct", t => {
  const { db, filename, ingest } = fixture(t);
  ingest(
    flow("zero", "2026-03-16T21:15:00.000Z", 0),
    flow("bad", tuesday, 400), flow("other", tuesday, 400, { sources: ["fixture"] }),
    flow("mismatch", tuesday, 400, { bytes: 399, direct_bytes: 399 }),
  );
  db.prepare("update traffic_facts set evidence_json = ? where fact_id = ?").run("bad-private-json", "fact-bad");
  const history = trafficCoverageHistory(filename, now);
  const today = history.daily.at(-1);
  assert.equal(today.status, "zero");
  assert.equal(today.samples, 1);
  assert.equal(today.observedSlots, 1);
  assert.equal(today.missingSlots, 3);
  assert.equal(today.excludedRows, 3);
  assert.equal(today.partial, true);
  assert.equal(today.dnsPct, null);
  assert.equal(today.appsOfNamedPct, null);
  assert.equal(today.appsOfAllPct, null);
  assert.equal(history.daily[0].status, "no_samples");
  assert.equal(history.daily[0].missingSlots, 288);
  assert.doesNotMatch(JSON.stringify(history), /bad-private-json/);
});

test("a poll larger than the in-memory batch still occupies one slot and keeps every byte", t => {
  const { filename, ingest } = fixture(t);
  const facts = Array.from({ length: 513 }, (_, i) => flow(i, tuesday, 2));
  const last = facts.at(-1);
  Object.assign(last, dns(host), {
    dns_status: "approximate_ts", dns_link_confidence: "medium", destination_confidence: "dns_medium",
    evidence_json: JSON.stringify({ ...JSON.parse(last.evidence_json), dns_link_type: "connection_start" }),
  });
  ingest(...facts);
  const today = trafficCoverageHistory(filename, now).daily.at(-1);
  assert.equal(today.samples, 513);
  assert.equal(today.flowBytes, 1026);
  assert.equal(today.connectionStartBytes, 2);
  assert.equal(today.observedSlots, 1);
  assert.equal(today.missingSlots, 2);
  assert.equal(today.appsOfNamedPct, 100);
});

test("the CLI reads only the existing Console database and never outputs error details", t => {
  const { db, dir } = fixture(t);
  db.close();
  const run = data => spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/traffic-coverage-history.mjs")], {
    encoding: "utf8", env: { ...process.env, GHOSTROUTE_CONSOLE_DATA_DIR: data, GHOSTROUTE_TRAFFIC_RETENTION_DAYS: "14" },
  });
  const ok = run(dir);
  assert.equal(ok.status, 0);
  const history = JSON.parse(ok.stdout);
  assert.equal(history.weekly[0].retentionRisk, true);
  assert.equal(history.weekly[1].status, "no_samples");
  const missing = join(dir, "private-no-database");
  const failed = run(missing);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.doesNotMatch(failed.stderr, /private|ghostroute\.db|sqlite|\.mjs/);
  assert.equal(existsSync(missing), false);
});
