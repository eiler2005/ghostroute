import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkTrafficQuality } from "../modules/traffic-intelligence/lib/traffic-quality.mjs";

const exporter = fileURLToPath(new URL("../modules/traffic-observatory/bin/traffic-facts", import.meta.url));
const now = Date.parse("2026-03-16T08:42:00.000Z");
const client = "192.0.2.10";
const hash = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex");
const iso = ms => new Date(ms).toISOString();
const belowTarget = [7_031_250, 2_343_750, 3_125_000];
const atTarget = [8_000_000, 2_000_000, 2_500_000];

// Each poll has three independent destinations. A fresh address per poll keeps
// the DNS correlation window from linking answers across test cases.
function report({ bytes = () => atTarget, omit = [], lag = 0, shared, continued = false, domain = "fixture.googlevideo.com" } = {}) {
  const flow_samples = [], dns_queries = [];
  for (let poll = 0; poll < 9; poll++) {
    if (omit.includes(poll)) continue;
    const time = now - lag - 60_000 - (8 - poll) * 300_000;
    const ts = iso(time);
    for (const [index, total] of bytes(poll).entries()) {
      const ip = `198.51.100.${1 + poll * 3 + index}`;
      const source = index === 1 ? "conntrack_event_delta" : "conntrack_connection_delta";
      flow_samples.push({
        ts, client_ip: client, remote_ip: ip, remote_port: "443", proto: "tcp", route: "Unknown",
        source, allocation_basis: "observed_delta", destination_kind: "ip", status: "ok", connections: 1,
        out_bytes: 10, in_bytes: total - 10, total_bytes: total,
        sample_id: hash(ts, client, ip, "443", "tcp", total, source),
      });
      if (index === 2) continue;
      if (continued) flow_samples.at(-1).connection_start_utc = iso(time - 900_000);
      const names = index === 0 ? [domain] : shared ?? ["unclassified.invalid"];
      for (const domain of names) {
        dns_queries.push({
          id: hash(ts, ip, domain), ts: iso(time - (continued ? 905_000 : 5000)), client_ip: client, domain,
          qtype: "A", answer_ip: ip, event_type: "answer", source: "dnsmasq", status: "ok", ts_source: "source_seconds",
        });
      }
    }
  }
  const evidence = {
    schema_version: 1, generated_at: iso(now), source: { command: "traffic-evidence", schema: "traffic-evidence-v1" },
    window: { period: "today", timezone: "Europe/Moscow", start_ts_utc: "2026-03-15T21:00:00.000Z", end_ts_utc: "2026-03-16T21:00:00.000Z" },
    flow_samples, dns_queries, warnings: [],
    collector_metrics: { source_row_counts: { flow_samples: flow_samples.length, dns_queries: dns_queries.length } },
  };
  const directory = mkdtempSync(join(tmpdir(), "traffic-quality-"));
  try {
    const file = join(directory, "evidence.json");
    writeFileSync(file, JSON.stringify(evidence));
    return JSON.parse(execFileSync(exporter, ["--json", "today", "--with-evidence"], {
      encoding: "utf8", env: {
        PATH: process.env.PATH, GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE: file,
        GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE: "0", GHOSTROUTE_TRAFFIC_STATE_DIR: directory,
      },
    }));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const boundary = report();

test("RAM comparison checks both boundaries and byte deltas, with no release decision or identifiers", () => {
  const command = fileURLToPath(new URL("../modules/traffic-intelligence/bin/ram-compare.mjs", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "ram-window-"));
  const files = ["before", "after"].map(f => join(directory, f));
  // The ninth production poll ends one minute before now. Align to polls 6–8.
  const start = now / 1000 - 60 - 4 * 300 + 12;
  const a = { start, status: "trial", updated: start + 300, observed_s: 300, windows: 5, wan_windows: 5,
    gaps: 0, missing: 0, host_losses: 0, quic_enabled: true, wan_rx: 800, wan_tx: 100,
    bytes: { measured: 70, up: 20, down: 50, tcp: 70, dns: 40, named: 40, unnamed_tcp: 30 } };
  const b = { ...a, updated: start + 900, observed_s: 900, windows: 15, wan_windows: 15,
    wan_rx: 1500, wan_tx: 300, apps: { private: 55 },
    bytes: { measured: 170, up: 30, down: 140, tcp: 130, udp: 40, dns: 50, tls: 50,
      named: 100, unnamed_tcp: 30, unnamed_udp: 40, app: 55, app_named: 45, app_without_name: 10 } };
  function run(last, data = boundary, first = a) {
    [first, last].forEach((value,i) => writeFileSync(files[i], JSON.stringify(value)));
    const input = join(directory, "facts");
    writeFileSync(input, JSON.stringify(data));
    const fd = openSync(input, "r");
    try {
      return spawnSync(process.execPath, [command, ...files],
        { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 10_000 });
    } finally {
      closeSync(fd);
    }
  }
  try {
    const result = run(b);
    assert.equal(result.status, 0);
    const pair = JSON.parse(result.stdout);
    assert.equal(pair.diagnosticOnly, true);
    assert.equal(pair.sameFlowPopulation, false);
    assert.equal(pair.facts.total, 25_000_000);
    assert.equal(pair.facts.namedPct, 80);
    assert.equal(pair.pilot.namedPct, 60);
    assert.equal(pair.pilot.appsOfNamedPct, 75);
    assert.equal(pair.pilot.appsOfAllPct, 55);
    assert.deepEqual(pair.wan, {rx:700, tx:200});
    const timed = r => ({...r, sample_start:start, sample_end:r.updated, updated:r.updated+6,
      tls_active:true, host_active:true, host_partial_windows:0});
    assert.deepEqual(JSON.parse(run(timed(b), boundary, timed(a)).stdout), pair);
    for (const change of [{host_partial_windows:1}, {tls_active:false}, {host_active:false},
      {sample_start:start+1}, {sample_end:b.updated-5}, {updated:b.updated+16},
      {sample_end:null}, {updated:b.updated-1}]) {
      assert.equal(run({...timed(b),...change}, boundary, timed(a)).status, 1);
    }
    assert.equal(run(timed(b)).status, 1);
    assert.doesNotMatch(result.stdout, /private|googlevideo|192\.0\.2\.|pass/i);
    for (const change of [{start:start+1}, {gaps:1}, {missing:1}, {host_losses:1}, {wan_tx:0},
      {wan_windows:14}, {updated:b.updated+31}, {status:"stale"}, {quic_enabled:false},
      {bytes:{...b.bytes,down:142}}, {bytes:{...b.bytes,app_named:60}}]) {
      assert.equal(run({...b,...change}).status, 1);
    }
    for (const omit of [[5],[6],[7]]) assert.equal(run(b, report({omit})).status, 1);
    const duplicate = structuredClone(boundary);
    duplicate.traffic_evidence.flow_samples.push(duplicate.traffic_evidence.flow_samples[18]);
    duplicate.collector_metrics.source_row_counts.flow_samples++;
    assert.equal(run(b, duplicate).status, 1);
  } finally {
    rmSync(directory, { recursive:true, force:true });
  }
});

test("host evidence is exclusive to a matching stream and never boosts DNS", () => {
  const data = structuredClone(boundary);
  const sample = data.traffic_evidence.flow_samples[0];
  const row = data.traffic_facts.find(item => item.sample_id === sample.sample_id);
  const domain = row.dns_qname;
  Object.assign(sample, { stream_key: "ba9e340f9fac0778", connection_start_utc: sample.ts,
    name_source: "flow_host", connection_name: domain, name_observed_utc: sample.ts });
  Object.assign(row, { dns_qname: "", dns_link_id: "", dns_status: "no_match",
    destination_confidence: "connection_host", connection_host: domain });
  const result = checkTrafficQuality(data, now);
  assert.equal(result.dnsPass, false);
  assert.equal(result.destinationsPass, true);
  assert.equal(result.coverage.destinations.identifiedPct, 80);
  assert.equal(result.coverage.applications.ofIdentifiedPct, 80);
  assert.equal(result.coverage.applications.attributedPct, 64);
  assert.deepEqual(result.warnings, ["dns_below_target"]);
  for (const change of [{ connections: 2 }, { name_source: "dns_answer" },
    { stream_key: "" }, { connection_name: "other.invalid" },
    { name_observed_utc: iso(Date.parse(sample.ts) - 4000) }]) {
    const bad = structuredClone(data);
    Object.assign(bad.traffic_evidence.flow_samples[0], change);
    assert.equal(checkTrafficQuality(bad, now).status, "invalid");
  }
});

test("unknown UDP stays in flow totals and only same-client answers count in the diagnostic", () => {
  const data = structuredClone(boundary);
  const evidence = data.traffic_evidence;
  let index = 0;
  for (const row of data.traffic_facts.filter(r => r.evidence_level === "flow_sample" && !r.dns_qname)) {
    const sample = evidence.flow_samples.find(s => s.sample_id === row.sample_id);
    const device = index++ === 0 ? "192.0.2.222" : client;
    Object.assign(sample, { client_ip: device, client_key: device, proto: "udp", remote_port: "55000" });
    Object.assign(row, { client_ip: device, client_key: device, protocol: "udp", destination_port: 55000 });
    evidence.dns_queries.push({ ...evidence.dns_queries[0], id: `udp-${index}`, client_ip: client, answer_ip: row.destination_ip });
    if (index === 2) sample.connection_start_utc = sample.ts;
  }
  data.collector_metrics.source_row_counts.dns_queries = evidence.dns_queries.length;
  const result = checkTrafficQuality(data, now);
  const missing = result.coverage.unidentified;
  assert.equal(result.coverage.flowBytes, 112_500_000);
  assert.equal(missing.byTransport.udp, 22_500_000);
  assert.deepEqual(missing.udp, {
    largestClientBytes: 20_000_000, largestClientPct: 88.9,
    withoutStartBytes: 20_000_000, noClientAnswerBytes: 2_500_000,
  });
  assert.equal(result.status, "pass");
  assert.equal(result.coverage.destinations.identifiedPct, 80);
  assert.doesNotMatch(JSON.stringify(result), /192\.0\.2\.|198\.51\.100\.|googlevideo/);
});

test("v3 accepts exactly 80% named flow bytes and 80% catalog bytes among named flows", () => {
  const result = checkTrafficQuality(boundary, now);
  assert.equal(result.status, "pass");
  assert.equal(result.dnsPass, true);
  assert.equal(result.appsPass, true);
  assert.equal(result.coverage.dns.namedPct, 80);
  assert.equal(result.coverage.applications.ofNamedPct, 80);
  assert.equal(result.coverage.applications.ofAllPct, 64);
  assert.deepEqual(result.warnings, []);
});

test("background services supply measured names but cannot pass the application minimum", () => {
  const data = report({ bytes: () => [12_500_000], domain: "push.apple.com" });
  assert.ok(data.traffic_facts.every(f => f.traffic_class === "service_background"));
  const result = checkTrafficQuality(data, now);
  assert.equal(result.coverage.destinations.identifiedPct, 100);
  assert.equal(result.coverage.applications.attributedBytes, 0);
  assert.equal(result.status, "below_minimum");
});

test("the optional start breakdown explains gaps without removing older transfers from the gate", () => {
  const data = report({continued:true, bytes: () => [8_000_000, 2_000_000, 5_000_000]});
  const result = checkTrafficQuality(data, now);
  assert.equal(result.status, "below_minimum");
  assert.equal(result.coverage.destinations.identifiedPct, 66.7);
  assert.deepEqual(result.coverage.startEvidence, {
    withStartBytes: 90_000_000, identifiedWithStartBytes: 90_000_000, withStartPct: 100,
    withoutStartBytes: 45_000_000, identifiedWithoutStartBytes: 0, withoutStartPct: 0,
  });
  const unanchored = checkTrafficQuality(boundary, now).coverage.startEvidence;
  assert.equal(unanchored.withStartPct, null);
  assert.equal(unanchored.withoutStartPct, 80);
});

test("75% per stage no longer meets the 80% objective", () => {
  const minimum = checkTrafficQuality(report({bytes: () => belowTarget}), now);
  assert.equal(minimum.status, "below_minimum");
  assert.equal(minimum.minimumPct, 80);
  assert.equal(minimum.targetPct, 80);
  assert.equal(minimum.destinationsPass, false);
  assert.equal(minimum.coverage.dns.namedPct, 75);
  assert.equal(minimum.coverage.applications.ofNamedPct, 75);
  const close = checkTrafficQuality(report({ bytes: i => i === 8 ? [7_999_999, 2_000_001, 2_500_000] : atTarget }), now);
  assert.equal(close.status, "below_minimum");
  assert.equal(close.appsPass, false);
});

test("one byte below either minimum fails even when the displayed percentage rounds to 80", () => {
  const dns = checkTrafficQuality(report({ bytes: i => i === 8 ? [8_000_000, 1_999_999, 2_500_001] : atTarget }), now);
  assert.equal(dns.coverage.dns.namedPct, 80);
  assert.equal(dns.status, "below_minimum");
  assert.equal(dns.dnsPass, false);
  assert.equal(dns.appsPass, true);
  const apps = checkTrafficQuality(report({ bytes: i => i === 8 ? [7_999_999, 2_000_001, 2_500_000] : atTarget }), now);
  assert.equal(apps.coverage.applications.ofNamedPct, 80);
  assert.equal(apps.status, "below_minimum");
  assert.equal(apps.dnsPass, true);
  assert.equal(apps.appsPass, false);
});

test("shared answers contribute to flow volume but never increase named bytes", () => {
  const result = checkTrafficQuality(report({ shared: ["unclassified.invalid", "other.invalid"] }), now);
  assert.equal(result.status, "below_minimum");
  assert.equal(result.dnsPass, false);
  assert.equal(result.coverage.dns.namedPct, 64);
  assert.ok(result.coverage.dns.sharedBytes > 0);
  assert.equal(result.coverage.applications.ofNamedPct, 100);
});

test("a background candidate vetoes app-only consensus without changing either name ratio", () => {
  for (const [shared, expected] of [
    [["video.googlevideo.com", "www.youtube.com"], 18_000_000],
    [["ads.youtube.com", "www.youtube.com"], 0],
    [["www.apple.com", "push.apple.com"], 0],
  ]) {
    const result = checkTrafficQuality(report({ shared }), now);
    assert.equal(result.coverage.flowBytes, 112_500_000);
    assert.equal(result.coverage.dns.sharedBytes, 18_000_000);
    assert.equal(result.coverage.destinations.identifiedBytes, 72_000_000);
    assert.equal(result.coverage.applications.consensusBytes, expected);
    assert.equal(result.coverage.applications.attributedBytes, 72_000_000 + expected);
    assert.equal(result.status, "below_minimum");
  }
});

test("app coverage uses byte totals across all nine polls, not an average of percentages", () => {
  // The arithmetic mean is 85%, but the busiest three polls account for 80% of bytes.
  const result = checkTrafficQuality(report({
    bytes: poll => poll < 3 ? [55_000_000, 45_000_000] : [12_500_000],
  }), now);
  assert.equal(result.coverage.dns.namedPct, 100);
  assert.equal(result.coverage.applications.ofNamedPct, 64);
  assert.equal(result.status, "below_minimum");
  assert.equal(result.dnsPass, true);
  assert.equal(result.appsPass, false);

  const uneven = checkTrafficQuality(report({
    bytes: poll => poll < 3 ? [7_000_000, 3_000_000, 2_500_000] : [9_500_000, 500_000, 2_500_000],
  }), now);
  assert.equal(uneven.status, "pass");
});

test("unlinked or cross-client DNS answers lose their name while preserving flow bytes", () => {
  for (const change of [
    data => { data.traffic_facts[0].dns_link_id = ""; },
    data => { data.traffic_evidence.dns_queries[0].client_ip = "192.0.2.99"; },
    data => { data.traffic_evidence.dns_queries[0].qtype = "AAAA"; },
    data => { data.traffic_evidence.flow_samples[0].name_source = "invalid"; },
    data => { data.traffic_evidence.flow_samples[0].stream_key = "ba9e340f9fac0778"; },
    data => {
      data.traffic_evidence.flow_samples[0].connections = 2;
      data.traffic_facts[0].connections = 2;
    },
    data => {
      const sample = data.traffic_evidence.flow_samples[0];
      sample.connection_start_utc = iso(Date.parse(sample.ts) - 100_000);
    },
  ]) {
    const data = structuredClone(boundary);
    change(data);
    const result = checkTrafficQuality(data, now);
    assert.equal(result.status, "below_minimum");
    assert.equal(result.dnsPass, false);
    assert.equal(result.coverage.flowBytes, 112_500_000);
    assert.equal(result.coverage.dns.namedBytes, 82_000_000);
  }
});

test("missing, empty, stale and low-volume polls cannot pass the quality check", () => {
  for (const [reason, options] of [
    ["missing poll", { omit: [4] }],
    ["empty report", { bytes: () => [] }],
    ["stale samples with a fresh report timestamp", { lag: 3_600_000 }],
    ["one quiet group", { bytes: poll => poll < 3 ? [800, 200, 250] : atTarget }],
  ]) {
    assert.equal(checkTrafficQuality(report(options), now).status, "insufficient", reason);
  }
});

test("both current and legacy output caps block a saturated poll", () => {
  function busy(count) {
    const data = structuredClone(boundary);
    const original = data.traffic_evidence.flow_samples[2];
    const fact = data.traffic_facts.find(row => row.sample_id === original.sample_id);
    for (let n = 3; n < count; n++) {
      const sample_id = hash("busy", n);
      data.traffic_evidence.flow_samples.push({...original, sample_id});
      data.traffic_facts.push({...fact, sample_id, fact_id:hash("fact", n)});
    }
    const counts = data.collector_metrics.source_row_counts;
    counts.traffic_facts = data.traffic_facts.length;
    counts.flow_samples = data.traffic_evidence.flow_samples.length;
    return checkTrafficQuality(data, now);
  }
  for (const n of [1200, 2400, 2401]) {
    const result = busy(n);
    assert.equal(result.status, "insufficient");
    assert.ok(result.reasons.includes("poll_limit"));
  }
  for (const n of [1199, 1201, 1500, 2399]) assert.equal(busy(n).status, "below_minimum");
});

test("inconsistent byte or row counts and replayed fact IDs invalidate the report", () => {
  for (const corrupt of [
    data => data.traffic_facts[0].unknown_bytes++,
    data => { data.traffic_facts[0].client_key = "wrong-device"; },
    data => { data.traffic_facts[0].route = "VPS"; },
    data => { data.traffic_facts[0].byte_confidence = "estimated"; },
    data => { data.traffic_facts[0].allocation_basis = "inferred"; },
    data => { data.traffic_facts[0].sources[1] = "conntrack_event_delta"; },
    data => { data.traffic_evidence.flow_samples[0].source = "unverified"; },
    data => { data.traffic_evidence.flow_samples[0].allocation_basis = "estimate"; },
    data => data.traffic_evidence.flow_samples[0].total_bytes++,
    data => data.collector_metrics.source_row_counts.traffic_facts++,
    data => { data.traffic_facts[1].fact_id = data.traffic_facts[0].fact_id; },
  ]) {
    const data = structuredClone(boundary);
    corrupt(data);
    assert.equal(checkTrafficQuality(data, now).status, "invalid", String(corrupt));
  }
});

test("an original answer can support a verified continuing tuple, never an IP-only estimate", () => {
  const data = report({ continued: true });
  const result = checkTrafficQuality(data, now);
  assert.equal(result.status, "pass");
  assert.equal(result.coverage.dns.connectionStartPct, 80);
  assert.equal(result.coverage.dns.exactClientPct, 0);
  delete data.traffic_evidence.flow_samples[0].connection_start_utc;
  assert.equal(checkTrafficQuality(data, now).status, "below_minimum");
});

test("a future sample, a malformed time, or a stale report cannot pass with perfect percentages", () => {
  assert.equal(checkTrafficQuality(boundary, now - 900_000).status, "insufficient");
  const stale = structuredClone(boundary);
  stale.generated_at = iso(now - 900_000);
  assert.equal(checkTrafficQuality(stale, now).status, "insufficient");
  const malformed = structuredClone(boundary);
  malformed.traffic_evidence.flow_samples[0].ts = "malformed";
  assert.equal(checkTrafficQuality(malformed, now).status, "invalid");
});

test("the release CLI rejects historical reports, filters and invalid input without echoing evidence", () => {
  const command = fileURLToPath(new URL("../modules/traffic-intelligence/bin/traffic-coverage.mjs", import.meta.url));
  for (const [args, input] of [
    [[], JSON.stringify({...boundary, generated_at: "2001-01-01T00:00:00.000Z"})],
    [["--since", iso(now)], JSON.stringify(boundary)],
    [[], "private-fixture-invalid-json"],
  ]) {
    // A large synchronous stdin pipe can block on macOS. Test the same
    // CLI with a regular file descriptor and a bounded child lifetime.
    const folder = mkdtempSync(join(tmpdir(), "coverage-stdin-"));
    const file = join(folder, "input");
    let fd;
    try {
      writeFileSync(file, input);
      fd = openSync(file, "r");
      const run = spawnSync(process.execPath, [command, "--check", ...args],
        { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 10_000 });
      assert.equal(run.status, 1);
      assert.doesNotMatch(run.stdout + run.stderr, /private-fixture|fixture\.googlevideo|192\.0\.2\./);
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(folder, { recursive: true, force: true });
    }
  }
});
