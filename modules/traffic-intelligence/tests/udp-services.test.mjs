import { test } from "node:test";
import assert from "node:assert/strict";
import { udpServices } from "../lib/udp-services.mjs";
import { trafficCoverage } from "../lib/traffic-coverage.mjs";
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

function transfer(put, host, port, deltas, client_ip = "192.0.2.1") {
  let stream_key;
  for (const [age, out_bytes, in_bytes] of deltas) {
    const { sample } = put(host, port, { sample: {
      ...(stream_key && { stream_key }), client_ip, ts: iso(now - age),
      connection_start_utc: iso(now - 900_000), out_bytes, in_bytes, total_bytes: out_bytes + in_bytes,
    } });
    stream_key = sample.stream_key;
  }
}

test("repeated UDP patterns describe exchange, concurrency and concentration without assigning a service", () => {
  const { put, run, report } = fixture();
  // Call-like, streaming, background upload and tunnel-like exchanges.
  transfer(put, zoom, 8801, [[600_000,40,60], [0,20,30], [300_000,50,50]]);
  transfer(put, zoom, 8801, [[300_000,0,900], [0,0,100]]);
  transfer(put, zoom, 8801, [[0,400,0], [300_000,100,0]], "192.0.2.2");
  transfer(put, zoom, 443, [[300_000,50,0], [0,0,50]]);
  const before = structuredClone(report);
  const coverage = trafficCoverage(report);
  const result = run();
  assert.deepEqual(result.behavior, {
    confidence: "low", streams: 4, samples: 9, bytes: 1850, upBytes: 660, downBytes: 1190,
    twoWayStreams: 1, oneWayStreams: 2, mixedStreams: 1,
    streamIntervals: 9, dominantIntervalBytes: 1450, maxSpanSeconds: 600, peakPollStreams: 2,
  });
  assert.deepEqual(result.all, totals(3, 250, 110, 140));
  assert.deepEqual(result.unknown, totals(6, 1600, 550, 1050));
  assert.deepEqual(trafficCoverage(report), coverage);
  assert.deepEqual(report, before);
  assert.doesNotMatch(JSON.stringify(result.behavior), /192\.0|sample-|fact-|2026-|zoom|teams/);
});

test("behavior excludes short spans, clipped windows, conflicting streams, names and grouped peers", () => {
  const { put, run, report } = fixture();
  transfer(put, zoom, 8801, [[0,40,60], [299_999,40,60]]);
  transfer(put, zoom, 8802, [[0,40,60], [300_000,40,60]]);
  report.traffic_facts.at(-1).bytes++;
  group(put);
  witness(put, report);
  seal(report);
  assert.equal(run().behavior, undefined);
  transfer(put, teams, 443, [[600_000,20,20], [599_999,30,30], [0,25,25]]);
  assert.equal(run({ since: now - 300_000 }).behavior, undefined);
  assert.equal(run({ until: now - 1 }).behavior, undefined);
  const result = run().behavior;
  assert.equal(result.streamIntervals, 2);
  assert.equal(result.dominantIntervalBytes, 100);
  assert.equal(result.peakPollStreams, 1);
});

test("repeated observations respect channel boundaries and never extend the requested interval", () => {
  const { put, run, report } = fixture();
  transfer(put, teams, 443, [[600_000,20,20], [300_000,30,30], [0,25,25]]);
  report.traffic_facts[0].channel = "other";
  assert.equal(run().behavior, undefined);
  const clipped = run({ since: now - 300_000 }).behavior;
  assert.equal(clipped.samples, 2);
  assert.equal(clipped.bytes, 110);
  assert.equal(clipped.maxSpanSeconds, 300);
  assert.equal(clipped.dominantIntervalBytes, 60);
});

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

// The router omits single-flow proof for an endpoint with multiple contributors.
function group(put, host = zoom, port = 8801, changes = {}) {
  const { fact, sample } = put(host, port, { ...changes, sample: {
    source: "conntrack_connection_delta", connections: 2, ...changes.sample,
  } });
  delete sample.stream_key;
  delete sample.connection_start_utc;
  return { fact, sample };
}

function witness(put, report, host = zoom, port = 8801, stamp = iso(now-1000)) {
  const domain = host === zoom ? "media.zoom.us" : "media.teams.microsoft.com";
  const { fact, sample } = put(host, port, { sample: {
    name_source:"dns_answer", connection_name:domain, name_observed_utc:iso(now-4000), ts:stamp,
  } });
  const id = "link-" + fact.fact_id;
  Object.assign(fact, {dns_qname:domain, destination:domain, destination_kind:"domain", dns_link_id:id,
    dns_status:"approximate_ts", dns_link_confidence:"medium"});
  const query = {id, domain, event_type:"answer", qtype:"A", status:"ok", ts_source:"source_seconds",
    ts:sample.name_observed_utc, client_ip:sample.client_ip, answer_ip:host};
  (report.traffic_evidence.dns_queries ??= []).push(query);
  (report.dns_links ??= []).push({id, domain, link_type:"connection_start", confidence:"medium",
    client_ip:sample.client_ip, client_key:fact.client_key, destination_ip:host, destination_port:port,
    dns_answer_ip:host, flow_event_ts_utc:stamp, dns_event_ts_utc:query.ts, protocol:"udp",
    evidence_json:JSON.stringify({dns_query:query, sample_id:sample.sample_id, connection_start_utc:sample.connection_start_utc})});
  return {fact,sample};
}

function seal(report) {
  const counts = new Map();
  for (const {ts} of report.traffic_evidence.flow_samples) counts.set(ts,(counts.get(ts)||0)+1);
  report.traffic_evidence.flow_poll_counts = [...counts].map(([ts,facts]) => ({ts,facts}));
}

test("unique grouped endpoints contribute once to the medium service estimate only", () => {
  const { put, report, run } = fixture();
  const first = group(put);
  first.fact.evidence_json = JSON.stringify({ sample:first.sample });
  group(put, zoom, "8801", { sample: { ts:iso(now), connections:3 } });
  group(put, teams, 3480);
  witness(put, report);
  witness(put, report, zoom, 8801, iso(now));
  witness(put, report, teams, 3480);
  put(zoom, 8802);
  seal(report);
  const before = structuredClone(report);
  const result = run();
  assert.deepEqual(result.all, totals(4, 400, 160, 240));
  assert.deepEqual(result.byService.zoom, totals(3, 300, 120, 180));
  assert.deepEqual(result.byService.teams, totals(1, 100, 40, 60));
  assert.deepEqual(result.grouped, totals(3, 300, 120, 180));
  assert.deepEqual(run({since:now}).grouped, totals(1, 100, 40, 60));
  assert.deepEqual(report, before);
  assert.doesNotMatch(JSON.stringify(result), /sample-|192\.0\.2\./);
});

test("a group needs complete receipts, independent verified names and no contradiction", () => {
  for (const corrupt of [
    ({evidence}) => delete evidence.flow_poll_counts,
    ({evidence}) => evidence.flow_poll_counts[0].facts++,
    ({evidence}) => evidence.flow_poll_counts.push(evidence.flow_poll_counts[0]),
    ({evidence}) => evidence.dns_queries.push({...evidence.dns_queries[0], id:"other", domain:"other.invalid"}),
    ({evidence}) => evidence.dns_queries.length = 0,
    ({report}) => report.dns_links[0].evidence_json = "{}",
    ({peer}) => peer.sample.name_source = "invalid",
    ({peer}) => peer.fact.client_key = "elsewhere",
    ({peer}) => peer.fact.dns_status = "shared",
    ({peer}) => peer.fact.route_basis = peer.sample.route_basis = "inbound",
    ({peer}) => peer.fact.bytes++,
    ({peer}) => peer.fact.sni = "other.invalid",
    ({peer}) => peer.fact.evidence_json = JSON.stringify({sample:{...peer.sample, remote_ip:teams}}),
    ({peer}) => peer.fact.evidence_json = "{",
    ({peer}) => peer.sample.candidate_descriptor = "conflict",
    ({peer}) => peer.fact.destination_port = "8802",
    ({peer}) => peer.sample.connection_start_utc = iso(now+1),
  ]) {
    const { put, report, run } = fixture();
    group(put);
    const peer = witness(put, report);
    seal(report);
    corrupt({evidence:report.traffic_evidence,report,peer});
    assert.equal(run().all.bytes,0,String(corrupt));
  }
});

test("the named witness must be consistent across the report, including outside the window", () => {
  for (const change of ["stable", "address", "stamp", "start", "link", "unnamed", "ambiguous"]) {
    const { put, report, run } = fixture();
    group(put);
    const current = witness(put, report);
    const stamp = iso(now - (change === "stamp" ? 1000 : 2000));
    const previous = change === "unnamed" ? put(zoom, 8801, {sample:{ts:stamp}}) :
      witness(put, report, change === "address" ? teams : zoom, 8801, stamp);
    previous.sample.stream_key = current.sample.stream_key;
    if (change === "start") previous.sample.connection_start_utc = iso(now - 2500);
    if (change === "link") report.dns_links[1].evidence_json = "{}";
    if (change === "ambiguous") previous.fact.dns_status = "shared";
    seal(report);
    assert.equal(run({since:now-1000}).all.bytes, change === "stable" ? 100 : 0, change);
    assert.equal(run().all.bytes, change === "stable" ? 100 : 0, change);
  }
});

test("incomplete or invalid receipts leave independently qualified single streams intact", () => {
  const { put, report, run } = fixture();
  group(put);
  witness(put, report);
  put(teams, 3480);
  seal(report);
  const evidence = report.traffic_evidence;
  const [receipt] = evidence.flow_poll_counts;
  assert.equal(run().grouped.bytes, 100);
  for (const counts of [null, [], Array(10).fill(receipt), [{...receipt, facts:2401}],
    [{...receipt, facts:"3"}], [{...receipt, ts:"invalid"}]]) {
    evidence.flow_poll_counts = counts;
    assert.deepEqual(run().all, totals(1,100,40,60));
    assert.equal(run().grouped, undefined);
  }
  evidence.flow_poll_counts = [receipt];
  report.dns_links[0].evidence_json = "{";
  assert.equal(run().all.bytes, 100);
  report.dns_links = [];
  evidence.flow_samples.length = 100_000;
  report.traffic_facts.length = 100_000;
  assert.equal(run().all.bytes, 100);
});

test("groups never replace a missing single stream proof or resolve collisions", () => {
  for (const change of [
    {connections:1}, {connections:"2"}, {connections:2.5}, {connections:101},
    {stream_key:""}, {stream_key:"0".repeat(16)}, {connection_start_utc:iso(now-2000)},
    {name_source:"invalid"}, {candidate_descriptor:"conflict"}, {dns_candidate_domains:["a.example"]},
    {status:"partial"}, {source:"conntrack_event_delta"}, {remote_port:"08801"},
    {client_ip:"invalid"}, {ts:iso(now + 1)}, {ts:"invalid"}, {out_bytes:1},
  ]) {
    const { put, report, run } = fixture();
    const { sample, fact } = group(put);
    witness(put, report);
    seal(report);
    Object.assign(sample, change);
    fact.connections = sample.connections;
    fact.sources[1] = sample.source;
    assert.equal(run().all.bytes, 0, JSON.stringify(change));
  }
  for (const fact of [
    {dns_status:"shared"}, {dns_link_id:"conflict"}, {sni:"media.example"},
    {traffic_class:"service_system"}, {evidence_json:"{}"}, {bytes_up:41},
    {route_basis:"inbound"}, {destination_ip:teams}, {accounting_status:"partial"},
  ]) {
    const { put, report, run } = fixture();
    group(put, zoom, 8801, { fact });
    witness(put, report);
    seal(report);
    assert.equal(run().all.bytes, 0, JSON.stringify(fact));
  }
  for (const collision of ["fact", "sample", "group", "named"]) {
    const { put, report, run } = fixture();
    const { fact, sample } = group(put);
    if (collision === "fact") report.traffic_facts.push({ ...fact });
    if (collision === "sample") report.traffic_evidence.flow_samples.push({ ...sample });
    if (collision === "group") group(put, zoom, "8801");
    if (collision === "named") put(zoom, 8801, { fact:{ dns_qname:"a.example" } });
    witness(put, report);
    seal(report);
    assert.equal(run().all.bytes, 0, collision);
  }
});

test("grouped endpoints require both directions, a matching media port and a unique network", () => {
  const { put, report, run } = fixture();
  group(put, zoom, 443);
  group(put, teams, 8801);
  group(put, zoom, 8801, { sample:{ out_bytes:0, in_bytes:100 } });
  group(put, "203.0.113.1", 3478);
  for (const [server, port] of [[zoom,443],[teams,8801],[zoom,8801],["203.0.113.1",3478]]) {
    witness(put,report,server,port);
  }
  seal(report);
  assert.equal(run().all.bytes, 0);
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
