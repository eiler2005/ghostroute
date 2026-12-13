import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { trafficCoverage } from "../modules/traffic-intelligence/lib/traffic-coverage.mjs";

const cli = fileURLToPath(new URL("../modules/traffic-intelligence/bin/client-day.mjs", import.meta.url));

function run(report) {
  return spawnSync(process.execPath, [cli], {input: JSON.stringify(report), encoding: "utf8"});
}

function read(report) {
  const result = run(report);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const client = { ip: "192.0.2.10", current: true, up: 20, down: 80, total: 100 };
const report = { source: "conntrack", measured_bytes: 100, clients: [client], intervals: 1 };

test("catalog evidence is byte weighted across all owners, including unnamed traffic", () => {
  const names = [["dns_answer", "youtu.be", 10], ["flow_host", "rr.example.googlevideo.com", 45],
    ["dns_answer", "unknown.invalid", 5], ["flow_host", "instagram.com", 20]];
  const input = { ...report, measured_bytes: 1000, clients: [
    { ...client, names }, { ...client, current: false, down: 780, total: 800 },
    { ...client, ip: "192.0.2.11", names: [["flow_host", "youtube.com", 25]] },
  ] };
  const data = read(input);
  assert.equal(data.diagnostic_only, true);
  assert.equal(data.intervals, 1);
  assert.deepEqual(data.clients[0].names, names);
  assert.deepEqual(data.clients[0].coverage, { bytes: 100, dns_bytes: 15, host_bytes: 65,
    domain_bytes: 80, app_bytes: 75, dns_pct: 15, domain_pct: 80, app_pct: 75 });
  assert.deepEqual(data.clients[0].apps, { YouTube: 55, "Instagram / Meta": 20 });
  assert.deepEqual(data.clients[1].apps, {});
  assert.equal(data.clients[1].coverage.app_pct, 0);
  assert.deepEqual(data.apps, { YouTube: 80, "Instagram / Meta": 20 });
  assert.deepEqual(data.coverage, { bytes: 1000, dns_bytes: 15, host_bytes: 90,
    domain_bytes: 105, app_bytes: 100, dns_pct: 1.5, domain_pct: 10.5, app_pct: 10 });
});

test("background, provider and substring hints do not become app bytes", () => {
  const names = [["flow_host", "clients3.google.com", 20], ["dns_answer", "youtube.com.example.invalid", 30],
    ["dns_answer", "push.apple.com", 10], ["dns_answer", "example.cloudfront.net", 20],
    ["flow_host", "ads.youtube.com", 20]];
  const data = read({ ...report, clients: [{ ...client, names }] });
  assert.equal(data.coverage.domain_pct, 100);
  assert.equal(data.coverage.app_bytes, 0);
  assert.deepEqual(data.apps, {});
});

test("v3 and client-day agree on background names even when the row lacks a service flag", () => {
  const names = [["dns_answer", "ads.youtube.com", 35], ["flow_host", "push.apple.com", 45],
    ["flow_host", "video.googlevideo.com", 20]];
  const day = read({ ...report, clients: [{ ...client, names }] });
  const rows = names.map(([source, name, bytes], index) => ({
    fact_id: String(index), evidence_level: "flow_sample", event_ts_utc: "2026-03-16T08:00:00Z",
    bytes, destination_kind: "domain", destination: name, traffic_class: "client",
    ...(source === "dns_answer" ? { dns_status: "exact", dns_qname: name }
      : { dns_status: "no_match", connection_host: name, destination_confidence: "connection_host" }),
  }));
  const v3 = trafficCoverage({ schema_version: 3, traffic_facts: rows });
  assert.equal(day.coverage.app_bytes, 20);
  assert.equal(v3.flowBytes, day.measured_bytes);
  assert.equal(v3.destinations.identifiedBytes, day.coverage.domain_bytes);
  assert.equal(v3.applications.attributedBytes, day.coverage.app_bytes);
});

test("accept the same short and alphanumeric labels as the router", () => {
  const names = [["flow_host", "lab.x", 10], ["dns_answer", "example.3com", 10]];
  const data = read({ ...report, clients: [{ ...client, names }] });
  assert.equal(data.coverage.domain_bytes, 20);
  assert.equal(data.coverage.app_bytes, 0);
});

test("distinguish no intervals, zero bytes and positive bytes without names", () => {
  for (const measured_bytes of [null, 0]) {
    const data = read({ ...report, measured_bytes, clients: [] });
    assert.equal(data.coverage.bytes, measured_bytes);
    for (const key of ["dns_pct", "domain_pct", "app_pct"]) assert.equal(data.coverage[key], null);
  }
  const data = read(report);
  assert.equal(data.coverage.bytes, 100);
  assert.equal(data.coverage.domain_pct, 0);
  assert.equal(data.coverage.app_pct, 0);
});

test("reject inconsistent counters, unsafe evidence and duplicate buckets without printing inputs", () => {
  const bucket = ["dns_answer", "private.invalid", 15];
  for (const bad of [{ ...report, measured_bytes: null }, { ...report, measured_bytes: 99 },
    { ...report, source: "estimate" }, ...[
      { up: 0 }, { up: -1, down: 101 }, { down: Number.MAX_SAFE_INTEGER },
      { names: [bucket, bucket] }, { names: [["flow_host", "private.invalid", 101]] },
      { names: [["dns_answer", "private.invalid", -1]] }, { names: [["shared", "private.invalid", 5]] },
      { names: [["flow_host", "https://private.invalid/", 10]] }, { names: [["dns_answer", "192.0.2.1", 1]] },
    ].map(fields => ({ ...report, clients: [{ ...client, ...fields }] }))]) {
    const result = run(bad);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private\.invalid|192\.0\.2/);
  }
});
