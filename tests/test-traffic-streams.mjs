import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkTrafficQuality } from "../modules/traffic-intelligence/lib/traffic-quality.mjs";
import { classifyAppFamily } from "../modules/traffic-intelligence/lib/app-family.mjs";
import { udpServices } from "../modules/traffic-intelligence/lib/udp-services.mjs";

const exporter = fileURLToPath(new URL("../modules/traffic-observatory/bin/traffic-facts", import.meta.url));
const end = Date.parse("2026-03-16T08:42:00.000Z");
const iso = t => new Date(t).toISOString();
const client = "192.0.2.10";
const remote = "198.51.100.10";
const first = "cdn.googlevideo.com";
const risk = "unknown.invalid";
const size = 6_000_000;

function read(streams, answers = [], ageMinutes = 180) {
  const birth = end / 1000 - 60 * ageMinutes;
  const state = mkdtempSync(join(tmpdir(), "stream-test-"));
  try {
    const rows = [];
    for (let poll = 0; poll < 9; poll++) {
      const time = iso(end - 60000 - (8 - poll) * 300000);
      for (const [i, [source, name, offset, who = client, up = 42, down = size - 42, fields = 25]] of streams.entries()) {
        rows.push([time, who, remote, 443, "tcp", "Unknown", up, down, up + down, 1,
          "conntrack_connection_delta", "observed_delta", "ip", "ok", "", "", "", "", "",
          "", birth, name, source, source === "shared" ? offset : offset == null ? "" : birth + offset,
          (i+1).toString(16).padStart(16, "0")].slice(0, fields).join("|"));
      }
    }
    writeFileSync(join(state, "lan-flow-facts.tsv"), rows.join("\n") + "\n");
    writeFileSync(join(state, "dns-query-facts.tsv"), answers.map(([who, name, delta]) =>
      [iso((birth + delta) * 1000), who, name, "A", remote, "answer", "dnsmasq", "ok", "source_seconds"].join("|")
    ).join("\n") + "\n");
    const result = JSON.parse(execFileSync(exporter, ["--json", "today", "--with-evidence"], {
      encoding: "utf8", env: { PATH: process.env.PATH, GHOSTROUTE_TRAFFIC_STATE_DIR: state,
        GHOSTROUTE_TRAFFIC_WINDOW_NOW: iso(end), GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN: "0",
        GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE: "0", GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE: "0" },
    }));
    // Export time always uses the wall clock, independent of the window fixture.
    result.generated_at = iso(end);
    return result;
  } finally { rmSync(state, { recursive: true, force: true }); }
}

test("a complete media poll can use a retained DNS witness without naming grouped bytes", t => {
  const state = mkdtempSync(join(tmpdir(), "media-poll-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const birth = end / 1000 - 7200;
  const stamp = "2026-03-16T08:41:04+0000";
  const row = [stamp, client, remote, 8801, "udp", "Unknown", 40, 60, 100, 2,
    "conntrack_connection_delta", "observed_delta", "ip", "ok", "", "", "", "", "", ""];
  const named = [...row.slice(0, 9), 1, ...row.slice(10), birth, "media.zoom.us",
    "dns_answer", birth - 3, "0000000000000001"];
  writeFileSync(join(state, "lan-flow-facts.tsv"), [row, named].map(r => r.join("|")).join("\n") + "\n");
  const catalog = { reviewedAt:end-1000, expiresAt:end+1000, zoom:["198.51.100.0/24"], teams:["203.0.113.0/24"] };
  for (const count of [2, 3]) {
    writeFileSync(join(state, "lan-flow-facts.status"),
      `${stamp}|ok|reason=sampled|rows=3|facts=${count}|duration_ms=3000|acct=1|` +
      "input_capped=0|dropped_groups=0|dropped_bytes=0|source=conntrack\n");
    const data = JSON.parse(execFileSync(exporter, ["--json", "today", "--with-evidence"], {
      env: { PATH:process.env.PATH, GHOSTROUTE_TRAFFIC_STATE_DIR:state, GHOSTROUTE_TRAFFIC_WINDOW_NOW:iso(end),
        GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN:"0", GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE:"0",
        GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE:"0" },
    }));
    assert.equal(data.traffic_evidence.dns_queries.length, 0);
    assert.equal(JSON.parse(data.dns_links[0].evidence_json).dns_query.source, "connection_registry");
    assert.equal(udpServices(data, catalog, {now:end}).byService.zoom.bytes, count === 2 ? 100 : 0);
    assert.equal(data.traffic_facts.find(f => f.connections === 2).dns_status, "no_match");
    assert.equal(data.traffic_facts.reduce((sum, f) => sum + f.bytes, 0), 200);
  }
});

test("legacy rows retain both directions without borrowing a parallel stream's name", () => {
  const data = read([
    ["", "", null, client, 10, 90, 20],
    ["", "", null, client, 20, 180, 21],
    ["flow_host", first, 1],
  ]);
  const { coverage, status } = checkTrafficQuality(data, end);
  assert.equal(status, "pass");
  assert.equal(coverage.flowBytes, 9 * (size + 300));
  assert.equal(coverage.destinations.identifiedBytes, 9 * size);
  assert.equal(coverage.applications.attributedBytes, 9 * size);
  assert.equal(coverage.dns.namedBytes, 0);
  assert.equal(data.traffic_facts.reduce((sum, f) => sum + f.bytes_up, 0), 9 * 72);
  assert.equal(data.traffic_facts.filter(f => f.connection_host).length, 9);
});

test("equal parallel streams stay distinct past an hour after DNS eviction", () => {
  const report = read([["flow_host", "mail.yandex.ru", 1], ["dns_answer", first, -2]]);
  const quality = checkTrafficQuality(report, end);
  assert.equal(quality.status, "pass");
  assert.equal(quality.coverage.flowBytes, 18 * size);
  assert.equal(quality.coverage.dns.connectionStartBytes, 9 * size);
  assert.equal(quality.coverage.destinations.connectionHostBytes, 9 * size);
  assert.equal(quality.coverage.applications.attributedPct, 100);
  assert.equal(report.traffic_evidence.dns_queries.length, 0);
  assert.equal(new Set(report.traffic_facts.map(f => f.fact_id)).size, 18);
  assert.ok(report.traffic_facts.every(f => f.client_ip === client && f.bytes_up === 42 &&
    f.bytes_down === size - 42 && f.bytes === f.unknown_bytes));
  const corrupted = structuredClone(report);
  const sample = corrupted.traffic_evidence.flow_samples.find(s => s.name_source === "dns_answer");
  sample.connection_name = risk;
  assert.ok(checkTrafficQuality(corrupted, end).coverage.destinations.identifiedBytes < 18 * size);
});

test("known transfers to a common address preserve each client's name, app and both directions", () => {
  const b = "192.0.2.11", c = "192.0.2.12", d = "192.0.2.13";
  const data = read([
    ["", "", null, client, 60, 6_000_000],
    ["", "", null, b, 5_000_000, 30],
    ["flow_host", "meet.google.com", 0, c, 30, 2_000_000],
    ["", "", null, d, 40, 4_000_000],
  ], [[b, "media.zoom.us", -10], [client, first, -2], [d, "youtube.com", 1]], 50);
  // The destination IP, poll timestamp and remote port are identical.
  // The fourth device has no name at birth, even though peers do.
  const truth = new Map([
    [client, [first, "YouTube", 60, 6_000_000]],
    [b, ["media.zoom.us", "Zoom", 5_000_000, 30]],
    [c, ["meet.google.com", "Google Meet", 30, 2_000_000]],
    [d, [remote, "Other / uncategorized", 40, 4_000_000]],
  ]);
  const pairs = new Set();
  for (const row of data.traffic_facts) {
    assert.equal(row.client_ip, row.client_key);
    assert.deepEqual([row.destination, classifyAppFamily(row).app_family, row.bytes_up, row.bytes_down],
      truth.get(row.client_ip));
    pairs.add(row.client_ip + "/" + row.event_ts_utc);
  }
  assert.equal(pairs.size, 36);
  const check = checkTrafficQuality(data, end);
  assert.equal(check.coverage.flowBytes, 9 * 17_000_160);
  assert.equal(check.coverage.destinations.identifiedBytes, 9 * 13_000_120);
  assert.equal(check.coverage.applications.attributedBytes, 9 * 13_000_120);
  assert.equal(check.status, "pass");
  assert.equal(check.destinationsTargetMet, true);
  assert.equal(check.appsPass, true);
  assert.deepEqual(check.warnings, ["dns_below_target"]);
});

test("an old start without a retained label cannot qualify by a journal lookup alone", () => {
  const data = read([["", "", null]], [[client, first, -2]]);
  assert.ok(data.traffic_facts.every(row => !row.dns_qname && row.destination === remote));
  const result = checkTrafficQuality(data, end);
  assert.equal(result.coverage.flowBytes, 9 * size);
  assert.equal(result.coverage.destinations.identifiedBytes, 0);
  assert.equal(result.coverage.applications.attributedBytes, 0);
  assert.equal(result.status, "below_minimum");
});

test("shared domains can agree on one app without adding a single domain byte", () => {
  const digest = createHash("sha256").update([first, "youtube.com"].sort().join("\n")).digest("hex");
  const report = read([["shared", digest, null]], [[client, first, -5], [client, "youtube.com", -1],
    ["192.0.2.15", risk, -4], [client, risk, 600]]);
  const result = checkTrafficQuality(report, end);
  assert.equal(result.coverage.dns.namedBytes, 0);
  assert.equal(result.coverage.applications.consensusBytes, 9 * size);
  assert.equal(result.coverage.unidentified.byReason.shared, 9 * size);
  assert.equal(result.coverage.unidentified.byTransport.tcp, 9 * size);
  assert.equal(result.status, "below_minimum");
  assert.ok(report.traffic_facts.every(row => !row.dns_qname && row.destination === remote &&
    classifyAppFamily(row).app_source === "dns_consensus"));
});

test("the complete shared set survives DNS rotation only on the original stream", () => {
  const birth = end / 1000 - 180 * 60;
  const descriptor = "15:cdn.googlevideo.com,3:youtube.com";
  const digest = (value, id = 1) => createHash("sha256")
    .update(["shared-v1", client, remote, "443", "tcp", String(id).padStart(16, "0"), birth, value].join("|")).digest("hex");
  const stream = ["shared", digest(descriptor), descriptor];
  const report = read([stream]);
  assert.equal(report.traffic_evidence.dns_queries.length, 0);
  assert.ok(report.traffic_facts.every(row => !row.dns_qname && row.destination === remote &&
    classifyAppFamily(row).app_source === "dns_consensus"));
  const result = checkTrafficQuality(report, end);
  assert.equal(result.coverage.flowBytes, 9 * size);
  assert.equal(result.coverage.applications.consensusBytes, 9 * size);
  assert.equal(result.coverage.destinations.identifiedBytes, 0);
  assert.equal(result.coverage.dns.namedBytes, 0);
  assert.equal(result.destinationsPass, false);
  for (const change of [{stream_key:"ba".repeat(8)}, {candidate_digest:"0".repeat(64)},
    {connection_start_utc:iso((birth+1)*1000)}, {candidate_descriptor:descriptor.replace("15:", "1:")}]) {
    const bad = structuredClone(report);
    Object.assign(bad.traffic_evidence.flow_samples[0], change);
    assert.equal(checkTrafficQuality(bad, end).coverage.applications.consensusBytes, 8 * size);
  }
  const bad = ["601:cdn.googlevideo.com,3:youtube.com", "1:youtube.com,2:youtube.com",
    "1:cdn.googlevideo.com,3:other.invalid", "1:youtube.com,3:cdn.googlevideo.com", "1:youtube.com,"];
  const malformed = read([...bad.map((value, i) => ["shared", digest(value, i+1), value]),
    stream, ["shared", digest(descriptor, 7), descriptor, "192.0.2.11"]]);
  for (const data of [malformed, read([stream], [[client, risk, -1]])]) {
    const coverage = checkTrafficQuality(data, end).coverage;
    assert.equal(coverage.applications.consensusBytes, 0);
    assert.equal(coverage.destinations.identifiedBytes, 0);
    assert.equal(coverage.flowBytes, data.traffic_facts.length * size);
  }
});

test("trimming a conflicting DNS answer cannot create a false consensus", () => {
  const digest = createHash("sha256").update([first, "youtube.com", risk].sort().join("\n")).digest("hex");
  const report = read([["shared", digest, null], ["conflict", "", null]],
    [[client, first, -5], [client, "youtube.com", -1]]);
  assert.equal(checkTrafficQuality(report, end).coverage.applications.attributedBytes, 0);
});

test("the quality check verifies shared app evidence against the same single stream and original answers", () => {
  const digest = createHash("sha256").update([first, "youtube.com"].sort().join("\n")).digest("hex");
  const data = read([["shared", digest, null]], [[client, first, -5], [client, "youtube.com", -1]]);
  for (const [validPolls, corrupt] of [
    [8, (sample, fact) => { sample.connections = fact.connections = 2; }],
    [8, sample => { sample.name_source = "invalid"; }],
    [8, sample => { sample.candidate_digest = "0".repeat(64); }],
    [8, (_, fact) => { fact.dns_candidate_domains = ["zoom.us", "media.zoom.us"]; }],
    [0, (_, __, raw) => { raw.dns_queries[0].client_ip = "192.0.2.99"; }],
    [0, (_, __, raw) => { raw.dns_queries[0].qtype = "AAAA"; }],
    [0, (sample, _, raw) => { raw.dns_queries[0].ts = sample.ts; }],
  ]) {
    const report = structuredClone(data);
    const sample = report.traffic_evidence.flow_samples[0];
    const fact = report.traffic_facts.find(row => row.sample_id === sample.sample_id);
    corrupt(sample, fact, report.traffic_evidence);
    const { coverage } = checkTrafficQuality(report, end);
    assert.equal(coverage.flowBytes, 9 * size);
    assert.equal(coverage.destinations.identifiedBytes, 0);
    assert.equal(coverage.applications.consensusBytes, validPolls * size, String(corrupt));
  }
});

test("a competing answer at birth prevents a retained pin from winning after rotation", () => {
  const streams = [["dns_answer", first, -2], ["flow_host", first, 1]];
  const conflict = read(streams, [[client, risk, -1]]);
  const clean = read(streams, [["192.0.2.11", risk, -1], [client, risk, 2]]);
  const { coverage } = checkTrafficQuality(conflict, end);
  assert.equal(coverage.flowBytes, 18 * size);
  assert.equal(coverage.unidentified.byReason.shared, 18 * size);
  assert.equal(coverage.destinations.identifiedBytes, 0);
  assert.equal(coverage.applications.consensusBytes, 0);
  assert.equal(coverage.applications.attributedBytes, 0);
  assert.equal(conflict.dns_links.length, 0);
  assert.ok(conflict.traffic_facts.every(row => row.dns_status === "shared" &&
    row.destination === remote && !row.dns_qname && !row.connection_host && !row.dns_candidate_domains));
  assert.equal(checkTrafficQuality(clean, end).coverage.destinations.identifiedBytes, 18 * size);
});

test("invalid time, conflicting evidence and cross-client attribution leave the bytes unassigned", () => {
  const data = read([["flow_host", risk, 1], ["flow_host", risk, 4], ["dns_answer", risk, 5],
    ["shared", "", null, "192.0.2.15"]], [[client, first, -1], [client, "youtube.com", -2]]);
  const result = checkTrafficQuality(data, end);
  assert.equal(result.coverage.flowBytes, size * 36);
  const missing = result.coverage.unidentified;
  assert.equal(missing.bytes, size * 36);
  assert.equal(missing.byReason.shared, size * 9);
  assert.equal(missing.byReason.rejected, size * 27);
  for (const buckets of [missing.byReason, missing.byTransport]) {
    assert.equal(Object.values(buckets).reduce((a,b) => a+b, 0), missing.bytes);
  }
  assert.equal(result.coverage.destinations.identifiedBytes, 0);
  assert.equal(result.coverage.applications.attributedBytes, 0);
});
