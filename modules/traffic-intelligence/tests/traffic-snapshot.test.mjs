import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkTrafficQuality } from "../lib/traffic-quality.mjs";

const cli = fileURLToPath(new URL("../bin/traffic-snapshot.mjs", import.meta.url));
const marker = "private-snapshot-marker";
const iso = time => new Date(time).toISOString();
const stamp = value => value.replace(/[:.]/g, "-");
const now = Date.now();

function fixture(time) {
  const generated_at = iso(time);
  const midnight = Date.parse(generated_at.slice(0, 10));
  const window = { period: "today", timezone: "UTC", start_ts_utc: iso(midnight),
    end_ts_utc: iso(midnight + 86_400_000) };
  const traffic_facts = [], flow_samples = [], dns_links = [], dns_queries = [];
  for (let poll = 0; poll < 9; poll++) {
    const ts = iso(time - 5000 - (8 - poll) * 300_000);
    const sample_id = `${marker}-sample-${poll}`;
    const fact_id = `${marker}-fact-${poll}`;
    const client_ip = "192.0.2.77", ip = "203.0.113.1", source = "conntrack_connection_delta", bytes = 10_000_000;
    flow_samples.push({ sample_id, ts, client_ip, remote_ip: ip, remote_port: "443", proto: "tcp",
      source, allocation_basis: "observed_delta", status: "ok", connections: 1,
      out_bytes: 10, in_bytes: bytes - 10, total_bytes: bytes });
    traffic_facts.push({ fact_id, sample_id, event_ts_utc: ts, evidence_level: "flow_sample",
      client_ip, client_key: client_ip, protocol: "tcp", destination: ip, destination_ip: ip, destination_port: "443",
      destination_kind: "ip", dns_status: "no_match", route: "Unknown", bytes, bytes_up: 10,
      bytes_down: bytes - 10, via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: bytes, connections: 1,
      sources: ["traffic-evidence", source], accounting_status: "ok", allocation_basis: "observed_delta",
      byte_confidence: "observed" });
  }
  const facts = { schema_version: 3, generated_at, window, source: { command: "traffic-facts", period: "today",
    source_report: "traffic-evidence" }, traffic_facts, dns_links,
    collector_metrics: { source_row_counts: { traffic_facts: traffic_facts.length,
      flow_samples: flow_samples.length, dns_queries: 0, dns_links: 0 } } };
  const evidence = { schema_version: 1, generated_at, window: { ...window },
    source: { command: "traffic-evidence", schema: "traffic-evidence-v1" }, flow_samples, dns_queries };
  return { facts, evidence };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), marker));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "snapshots"), output = join(dir, "output"), latest = join(output, "latest.json");
  mkdirSync(input);
  mkdirSync(output);
  const path = (kind, time) => join(input, `traffic_${kind}-${stamp(iso(time))}.json`);
  const put = (kind, time, value) => writeFileSync(path(kind, time), JSON.stringify(value));
  const putPair = (time, pair = fixture(time)) => {
    put("facts", time, pair.facts);
    put("evidence", time, pair.evidence);
    return pair;
  };
  const mount = join(dir, "catalog-fixture.mjs");
  writeFileSync(mount, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const open = fs.openSync;
    fs.openSync = (path, ...args) => open(path === "/catalog/media.json"
      ? new URL("./media.json", import.meta.url) : path, ...args);
    syncBuiltinESMExports();
  `);
  const run = (...args) => {
    const result = spawnSync(process.execPath, ["--import", mount, cli, ...(args.length ? args : [input, output])],
      { encoding: "utf8", timeout: 5000 });
    assert.equal(result.error, undefined);
    assert.doesNotMatch(result.stdout + result.stderr, /private-snapshot-marker|192\.0\.2\.77|203\.0\.113\.1/);
    return result;
  };
  return { dir, input, output, latest, path, put, putPair, run };
}

test("publishes medium service estimates only in the private aggregate without changing the check", t => {
  const { dir, output, latest, putPair, run } = workspace(t);
  const time = now - 1000, pair = fixture(time);
  const sample = pair.evidence.flow_samples.at(-1), fact = pair.facts.traffic_facts.at(-1);
  Object.assign(sample, { remote_port: "8801", proto: "udp", stream_key: "0000000000000001",
    connection_start_utc: iso(time - 10_000) });
  Object.assign(fact, { protocol: "udp", destination_port: "8801", traffic_class: "client",
    evidence_json: JSON.stringify({ sample }) });
  writeFileSync(join(dir, "media.json"), JSON.stringify({ reviewedAt: now - 2000, expiresAt: now + 60_000,
    zoom: ["203.0.113.0/24"], teams: ["198.51.100.0/24"] }));
  putPair(time, pair);
  assert.equal(run().status, 0);
  const { diagnosticOnly, generatedAt, processedAt, intelligence, ...result } = JSON.parse(readFileSync(latest));
  assert.deepEqual(result, checkTrafficQuality({ ...pair.facts, traffic_evidence: pair.evidence }));
  assert.equal(intelligence.udpServices.byService.zoom.bytes, sample.total_bytes);
  assert.equal(intelligence.udpServices.all.samples, 1);
  assert.equal(intelligence.udpServices.byService.teams.bytes, 0);
  assert.equal(intelligence.namedBytes, 0);
  assert.equal(intelligence.typedBytes, 0);
  assert.doesNotMatch(readFileSync(join(output, "clients.json"), "utf8"), /udpServices|zoom|teams/);
});

test("publishes the whole diagnostic check privately and skips a processed pair before parsing again", t => {
  const { latest, output, path, putPair, run } = workspace(t);
  const time = now - 1000;
  const { facts, evidence } = putPair(time);
  assert.equal(run().status, 0);
  const json = readFileSync(latest, "utf8");
  const { diagnosticOnly, generatedAt, processedAt, intelligence, ...result } = JSON.parse(json);
  assert.equal(diagnosticOnly, true);
  assert.equal(generatedAt, facts.generated_at);
  assert.equal(iso(Date.parse(processedAt)), processedAt);
  assert.ok(Date.parse(processedAt) >= now);
  assert.deepEqual(result, checkTrafficQuality({ ...facts, traffic_evidence: evidence }));
  assert.equal(intelligence.flowBytes, result.coverage.flowBytes);
  assert.equal(intelligence.typedBytes, 0);
  assert.equal(intelligence.uploadBytes, 90);
  assert.equal(intelligence.udpServices.diagnosticOnly, true);
  assert.equal(intelligence.udpServices.available, false);
  assert.equal(intelligence.udpServices.all, null);
  const privatePath = join(output, "clients.json");
  assert.equal(statSync(privatePath).mode & 0o777, 0o600);
  const privateJson = readFileSync(privatePath, "utf8");
  assert.doesNotMatch(privateJson, /private-snapshot-marker|192\.0\.2\.77|203\.0\.113\.1/);
  const sidecar = JSON.parse(privateJson);
  assert.equal(sidecar.generatedAt, generatedAt);
  assert.equal(Object.keys(sidecar.clients).length, 1);
  assert.equal(Object.values(sidecar.clients)[0].flowBytes, result.coverage.flowBytes);
  assert.equal(statSync(latest).mode & 0o777, 0o600);
  assert.doesNotMatch(json, /private-snapshot-marker|192\.0\.2\.77|203\.0\.113\.1/);
  const original = statSync(latest, { bigint: true });
  // An invalid body would fail if the unchanged publisher stamp were parsed again.
  writeFileSync(path("facts", time), `not JSON: ${marker}`);
  assert.equal(run().status, 0);
  assert.equal(readFileSync(latest, "utf8"), json);
  assert.equal(statSync(latest, { bigint: true }).ino, original.ino);
  assert.equal(statSync(latest, { bigint: true }).mtimeNs, original.mtimeNs);
  assert.deepEqual(readdirSync(output).sort(), ["clients.json", "latest.json"]);
});

test("waits for the newest complete pair, ignoring staging files and never moving backwards", t => {
  const { latest, output, path, put, putPair, run } = workspace(t);
  assert.equal(run().status, 2);
  const old = now - 900_000, newer = now - 1000;
  putPair(old);
  put("facts", newer, fixture(newer).facts);
  writeFileSync(`${path("evidence", newer)}.random.tmp`, JSON.stringify(fixture(newer).evidence));
  assert.equal(run().status, 2);
  assert.deepEqual(readdirSync(output), []);
  put("evidence", newer, fixture(newer).evidence);
  assert.equal(run().status, 0);
  const saved = readFileSync(latest, "utf8");
  assert.equal(JSON.parse(saved).generatedAt, iso(newer));
  rmSync(path("facts", newer));
  assert.equal(run().status, 2);
  rmSync(path("evidence", newer));
  assert.equal(run().status, 2);
  assert.equal(readFileSync(latest, "utf8"), saved);
});

test("publishes real stale diagnostics and preserves the last good output across bad inputs", t => {
  const { latest, path, putPair, run } = workspace(t);
  const stale = now - 900_000, newer = now - 1000;
  putPair(stale);
  assert.equal(run().status, 0);
  const saved = readFileSync(latest, "utf8");
  const diagnostic = JSON.parse(saved);
  assert.equal(diagnostic.status, "insufficient");
  assert.ok(diagnostic.reasons.includes("stale_or_future"));
  for (const breakPair of [
    ({ facts }) => { facts.generated_at = iso(newer - 1); },
    ({ evidence }) => { evidence.window.timezone = "mismatch"; },
    ({ evidence }) => { evidence.window.period = "yesterday"; },
    ({ evidence }) => { evidence.schema_version = 2; },
    ({ facts }) => { facts.traffic_facts[0].unknown_bytes++; },
  ]) {
    const pair = fixture(newer);
    breakPair(pair);
    putPair(newer, pair);
    assert.equal(run().status, 1);
    assert.equal(readFileSync(latest, "utf8"), saved);
  }
  writeFileSync(path("facts", newer), `{"${marker}": malformed}`);
  assert.equal(run().status, 1);
  assert.equal(readFileSync(latest, "utf8"), saved);
  const future = now + 60_000;
  putPair(future);
  assert.equal(run().status, 1);
  assert.equal(readFileSync(latest, "utf8"), saved);
});

test("rejects links, nonregular files, and a pair above the total size limit", t => {
  const { dir, latest, path, putPair, run } = workspace(t);
  const time = now - 1000;
  putPair(time);
  const facts = path("facts", time);
  const source = join(dir, "regular.json");
  writeFileSync(source, readFileSync(facts));
  rmSync(facts);
  symlinkSync(source, facts);
  assert.equal(run().status, 1);
  rmSync(facts);
  linkSync(source, facts);
  assert.equal(run().status, 1);
  rmSync(facts);
  mkdirSync(facts);
  assert.equal(run().status, 1);
  rmSync(facts, { recursive: true });
  putPair(time);
  truncateSync(facts, 193 * 1024 * 1024);
  truncateSync(path("evidence", time), 192 * 1024 * 1024);
  assert.equal(run().status, 1);
  putPair(time);
  symlinkSync(source, latest);
  assert.equal(run().status, 1);
  assert.deepEqual(JSON.parse(readFileSync(source, "utf8")), fixture(time).facts);
  assert.equal(run(dir, join(dir, "does-not-exist")).status, 1);
});

test("untrusted latest metadata cannot suppress a valid snapshot", t => {
  const { latest, putPair, run } = workspace(t);
  const time = now - 1000;
  putPair(time);
  writeFileSync(latest, JSON.stringify({ diagnosticOnly: true, generatedAt: iso(time + 120_000),
    processedAt: iso(time), status: "insufficient", coverage: { flowBytes: 123 } }), { mode: 0o600 });
  assert.equal(run().status, 0);
  assert.equal(JSON.parse(readFileSync(latest, "utf8")).generatedAt, iso(time));
});
