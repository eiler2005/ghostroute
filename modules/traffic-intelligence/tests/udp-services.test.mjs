import { test } from "node:test";
import assert from "node:assert/strict";
import { udpServices } from "../lib/udp-services.mjs";
import { formatTrafficTypeSummary } from "../lib/traffic-type-summary.mjs";
import { readMediaCatalog } from "../lib/network-catalog.mjs";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const now = Date.parse("2026-01-02T00:00:00Z");
const iso = ms => new Date(ms).toISOString();
const catalog = { reviewedAt: now - 1000, expiresAt: now + 1000,
  zoom: ["192.0.2.0/24", "203.0.113.0/25"], teams: ["198.51.100.0/24", "203.0.113.0/24"] };
const zoom = "192.0.2.30", teams = "198.51.100.30";
const totals = (samples, bytes, upBytes, downBytes) => ({ samples, bytes, upBytes, downBytes });

function fixture() {
  const report = { schema_version: 3, traffic_facts: [], traffic_evidence: { flow_samples: [] } };
  function put(remote_ip, remote_port, changes = {}) {
    const n = report.traffic_facts.length + 1;
    const sample = {
      sample_id: `sample-${n}`, status: "ok", source: "conntrack_event_delta", allocation_basis: "observed_delta",
      ts: iso(now - 1000), connection_start_utc: iso(now - 3000), stream_key: n.toString(16).padStart(16, "0"),
      connections: 1, proto: "udp", client_ip: "192.0.2.1", remote_ip, remote_port,
      total_bytes: 100, out_bytes: 40, in_bytes: 60, ...changes.sample,
    };
    const fact = {
      fact_id: `fact-${n}`, sample_id: sample.sample_id, evidence_level: "flow_sample", accounting_status: "ok",
      sources: ["traffic-evidence", sample.source], allocation_basis: "observed_delta", byte_confidence: "observed",
      traffic_class: "client", event_ts_utc: sample.ts, client_ip: sample.client_ip, client_key: sample.client_ip,
      destination_ip: remote_ip, destination_kind: "ip", destination: remote_ip, destination_port: String(remote_port),
      protocol: sample.proto, connections: sample.connections, dns_status: "no_match", route: "Unknown",
      bytes: sample.total_bytes, bytes_up: sample.out_bytes, bytes_down: sample.in_bytes,
      direct_bytes: 0, via_vps_bytes: 0, unknown_bytes: sample.total_bytes, ...changes.fact,
    };
    report.traffic_facts.push(fact);
    report.traffic_evidence.flow_samples.push(sample);
    return { fact, sample };
  }
  return { put, report, run: (options = {}) => udpServices(report, catalog, { now, ...options }) };
}

test("media service and port must agree, overlapping ranges stay unknown and one-way intervals stay separate", () => {
  const { put, run } = fixture();
  for (const port of [3478, 3479, 8801, 8810]) put(zoom, port);
  for (const port of [3478, 3479, 3480, 3481]) put(teams, port);
  for (const port of [443, 8800, 8811, 3480]) put(zoom, port);
  put(teams, 8801);
  put("203.0.113.1", 3478);
  put("203.0.113.2", 8801);
  put("203.0.113.128", 3479);
  put("203.0.113.128", 443);
  put(zoom, 8801, { sample: { out_bytes: 0, in_bytes: 100 } });
  const result = run();
  assert.equal(result.available, true);
  assert.equal(result.confidence, "medium");
  assert.deepEqual(result.byService.zoom, totals(4, 400, 160, 240));
  assert.deepEqual(result.byService.teams, totals(5, 500, 200, 300));
  assert.deepEqual(result.all, totals(9, 900, 360, 540));
  assert.deepEqual(result.unknown, totals(9, 900, 320, 580));
  assert.deepEqual(result.ambiguous, totals(2, 200, 80, 120));
  assert.doesNotMatch(JSON.stringify(result), /192\.0|198\.51|203\.0|sample-|fact-/);
});

test("only unnamed observed single-stream IP deltas survive the evidence gates", () => {
  const { put, run } = fixture();
  for (const fact of [
    { evidence_level: "client_counter" }, { traffic_class: "service_system" }, { traffic_class: "service_background" },
    { dns_status: "shared" }, { dns_candidate_domains: ["example.invalid"] }, { dns_candidate_domains: {} },
    { dns_qname: "example.invalid" },
    { connection_host: "example.invalid" }, { sni: "example.invalid" }, { dns_link_id: "link" },
    { destination: "example.invalid" }, { destination_port: "443" }, { route_source: "policy" },
    { event_ts_utc: iso(now - 50) }, { bytes: 105 }, { bytes_up: 60, bytes_down: 40 }, { accounting_status: "bad" },
    { evidence_json: "{" }, { evidence_json: JSON.stringify({ sample: {} }) },
  ]) put(zoom, 8801, { fact });
  for (const sample of [
    { proto: "tcp" }, { status: "partial" }, { name_source: "shared" }, { name_source: "invalid" },
    { connection_name: "example.invalid" }, { candidate_digest: "bad" }, { connection_start_utc: "" },
    { connection_start_utc: iso(now) }, { stream_key: "" }, { connections: 2 }, { ts: iso(now + 1) },
    { ts: "2026-02-31T00:00:00Z" }, { ts: iso(now - 31 * 86400_000) }, { remote_port: "08801" },
    { remote_port: ["8801"] }, { client_ip: "not-an-address" }, { dns_candidate_domains: {} },
  ]) put(zoom, 8801, { sample });
  put(zoom, 8801, { sample: { route_basis: "inbound" }, fact: { route_basis: "inbound" } });
  const valid = put(zoom, 8801);
  valid.fact.evidence_json = JSON.stringify({ sample: valid.sample });
  assert.deepEqual(run().all, totals(1, 100, 40, 60));
  assert.deepEqual(run().unknown, totals(0, 0, 0, 0));
});

test("duplicate identities and reused stream keys are suppressed, consecutive distinct deltas survive", () => {
  const { put, report, run } = fixture();
  const duplicate = put(zoom, 8801);
  report.traffic_facts.push({ ...duplicate.fact });
  const duplicateSample = put(zoom, 8801);
  report.traffic_evidence.flow_samples.push({ ...duplicateSample.sample });
  const collision = put(zoom, 8801);
  put(teams, 3478, { sample: { stream_key: collision.sample.stream_key } });
  const reused = put(zoom, 8801);
  put(zoom, 8801, { sample: { stream_key: reused.sample.stream_key } });
  const first = put(zoom, 8801);
  put(zoom, 8801, { sample: { stream_key: first.sample.stream_key, ts: iso(now) } });
  assert.deepEqual(run().all, totals(2, 200, 80, 120));
  assert.deepEqual(run({ since: now }).all, totals(1, 100, 40, 60));
  assert.deepEqual(run({ until: now - 1000 }).all, totals(1, 100, 40, 60));
});

test("a conflicting or invalid earlier delta cannot be relabelled through a later unnamed poll", () => {
  for (const conflict of [{ fact: { dns_status: "shared" } }, { fact: { dns_qname: "other.example.invalid" } },
    { sample: { name_source: "flow_host" } }, { fact: { bytes: 42 } }, { sample: { status: "partial" } }]) {
    const { put, run } = fixture();
    const first = put(zoom, 8801, conflict);
    put(zoom, 8801, { sample: { stream_key: first.sample.stream_key, ts: iso(now) } });
    assert.deepEqual(run({ since: now }).all, totals(0, 0, 0, 0));
    assert.deepEqual(run().all, totals(0, 0, 0, 0));
  }
});

test("catalog validity, missing evidence and resource bounds fail closed with distinct unavailable statuses", () => {
  const { report, run } = fixture();
  assert.equal(run().status, "ok");
  assert.deepEqual(run().all, totals(0, 0, 0, 0));
  for (const [source, status] of [
    [null, "catalog_missing"], [{ ...catalog, expiresAt: now }, "catalog_stale"],
    [{ ...catalog, reviewedAt: now + 1 }, "catalog_stale"],
    [{ ...catalog, expiresAt: now + 7 * 86400_000 }, "catalog_invalid"],
    [{ ...catalog, teams: [] }, "catalog_invalid"], [{ ...catalog, zoom: null }, "catalog_invalid"],
    ...["192.0.2.1/24", "192.0.2.0/33", "192.0.2.0/0", "192.0.2.0/24/24", "::1/32"].map(
      prefix => [{ ...catalog, zoom: [prefix] }, "catalog_invalid"]),
  ]) {
    const result = udpServices(report, source, { now });
    assert.equal(result.status, status);
    assert.equal(result.available, false);
    assert.equal(result.all, null);
  }
  assert.equal(run({ until: now + 1 }).status, "window_invalid");
  assert.equal(udpServices({}, catalog, { now }).status, "report_invalid");
  report.traffic_facts.length = 100_001;
  assert.equal(run().status, "report_limit");
});

test("operator status keeps medium estimates separate, hides untrusted totals and preserves the release check", () => {
  const { put, run } = fixture();
  put(zoom, 8801);
  const coverage = { flowBytes: 140, destinations: { identifiedBytes: 40 }, trafficTypes: {} };
  const result = { coverage, intelligence: { udpServices: run() } };
  assert.match(formatTrafficTypeSummary(result, "en"), /medium confidence.*\n  Zoom — 100 bytes · Teams — 0 bytes/);
  assert.match(formatTrafficTypeSummary(result, "ru"), /средняя уверенность.*\n  Zoom — 100 байт · Teams — 0 байт/);
  assert.equal(formatTrafficTypeSummary(result, "en", { check: true }),
    formatTrafficTypeSummary({ coverage }, "en", { check: true }));
  coverage.destinations.identifiedBytes++;
  assert.match(formatTrafficTypeSummary(result, "ru"), /вне покрытия имён\)\n  недоступно/);
  result.intelligence.udpServices = udpServices({}, null);
  assert.match(formatTrafficTypeSummary(result, "en"), /excluded from name coverage\)\n  unavailable/);
});

test("private aggregate uses only the requested window and a bounded regular catalog", t => {
  const dir = mkdtempSync(join(tmpdir(), "media-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "media.json"), link = join(dir, "link");
  assert.equal(readMediaCatalog(file), null);
  writeFileSync(file, JSON.stringify(catalog));
  symlinkSync(file, link);
  assert.equal(readMediaCatalog(link), null);
  const { put, report } = fixture();
  put(zoom, 8801);
  put(teams, 3478, { sample: { ts: iso(now - 2000) } });
  const before = structuredClone(report);
  const result = udpServices(report, readMediaCatalog(file), { now, since: now - 1000, until: now });
  assert.deepEqual(result.all, totals(1, 100, 40, 60));
  assert.deepEqual(result.byService.teams, totals(0, 0, 0, 0));
  assert.deepEqual(report, before);
  writeFileSync(file, " ".repeat(32768) + JSON.stringify(catalog));
  assert.equal(readMediaCatalog(file), null);
  writeFileSync(file, "{");
  assert.equal(readMediaCatalog(file), null);
});
