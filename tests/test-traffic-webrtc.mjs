import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { analyzeTrafficWebrtc } from "../modules/traffic-intelligence/lib/traffic-webrtc.mjs";

const poll = Date.parse("2026-01-02T03:04:05Z");
const iso = time => new Date(time).toISOString();
const scope = { clientIp: "192.0.2.7", origin: "https://player.example.invalid" };
const frame = `${scope.origin}/private-fixture?fixture=redact-me`;
const remote = "203.0.113.1";
const port = 54700;
const routerUp = 1024, routerDown = 256 * 1024 - routerUp;

function routerFixture() {
  const traffic_facts = [], flow_samples = [], dns_queries = [];
  for (const [slot, end] of [poll - 300_000, poll].entries()) {
    const ts = iso(end);
    dns_queries.push({ event_type: "query", status: "ok", qtype: "A", ts,
      ts_source: "source_timestamp", domain: "stun42.example.invalid", client_ip: scope.clientIp });
    for (let peer = 1; peer <= 32; peer++) {
      const sample_id = `private-sample-${slot}-${peer}`, fact_id = `private-fact-${slot}-${peer}`;
      const ip = `203.0.113.${peer}`, client_ip = scope.clientIp;
      const bytes_up = peer <= 4 ? routerUp : 0, bytes_down = peer <= 4 ? routerDown : 10;
      const bytes = bytes_up + bytes_down;
      flow_samples.push({ sample_id, ts, client_ip, remote_ip: ip, remote_port: String(port), proto: "udp",
        source: "conntrack_connection_delta", status: "ok", allocation_basis: "observed_delta",
        out_bytes: bytes_up, in_bytes: bytes_down, total_bytes: bytes, connections: 1 });
      traffic_facts.push({ fact_id, sample_id, event_ts_utc: ts, evidence_level: "flow_sample",
        client_ip, client_key: client_ip, channel: "Home Wi-Fi/LAN", protocol: "udp",
        destination: ip, destination_ip: ip, destination_port: String(port), destination_kind: "ip", dns_status: "no_match",
        bytes, bytes_up, bytes_down, route: "Unknown", unknown_bytes: bytes, via_vps_bytes: 0, direct_bytes: 0,
        accounting_status: "ok", allocation_basis: "observed_delta", byte_confidence: "observed", connections: 1,
        sources: ["traffic-evidence", "conntrack_connection_delta"] });
    }
  }
  return { schema_version: 3, traffic_facts, traffic_evidence: { flow_samples, dns_queries } };
}

function stats(bytesSent, bytesReceived, { local = {}, peer = {}, pair = {}, transport = {} } = {}) {
  return {
    transport: { type: "transport", selectedCandidatePairId: "pair", selectedCandidatePairChanges: 4, ...transport },
    pair: { type: "candidate-pair", state: "succeeded", localCandidateId: "local", remoteCandidateId: "peer",
      bytesSent, bytesReceived, nominated: true, ...pair },
    local: { type: "local-candidate", candidateType: "host", protocol: "udp", address: scope.clientIp, ...local },
    peer: { type: "remote-candidate", candidateType: "srflx", protocol: "udp", address: remote, port, ...peer },
  };
}

const pc = "private-peer-id";
const before = poll - 3_000.25, after = poll - 2_000.125;
const create = (url = frame, peer = pc, at = before - 500) => [at, "create", peer, {}, url];
const getStats = (at, value, peer = pc) => [at, "getStats", peer, value];
const snapshots = (first = stats(500, 1400), second = stats(515, 1500)) =>
  [create(), getStats(before, first), getStats(after, second)];

function dump(entries) {
  let previous = 0;
  const lines = entries.map(([at, ...event]) => {
    const delta = at - previous;
    previous = at;
    return JSON.stringify([...event, delta]);
  });
  return ["RTCStatsDump", '{"fileFormat":3}', ...lines, ""].join("\r\n");
}

const analyze = (entries = snapshots(), report = routerFixture(), scoped = scope) =>
  analyzeTrafficWebrtc(report, dump(entries), scoped);

test("sums globally timed deltas and counts the router flow once", () => {
  const entries = [
    [before - 1_000, "create", null, {}],
    create(),
    getStats(before, stats(500, 1400)),
    getStats(before - 200, stats(800, 1700), "unscoped-peer"),
    getStats(after, stats(515, 1500)),
    getStats(poll, stats(540, 1800)),
  ];
  assert.deepEqual(analyze(entries), {
    diagnosticOnly: true, correlationConfidence: "client_ip_tuple_time",
    matchedFacts: 1, matchedStatsIntervals: 2, redactedLocalAddressIntervals: 0,
    browserPayloadBytes: { up: 40, down: 400 }, routerFlowBytes: { up: routerUp, down: routerDown },
  });
});

test("requires matching scope, a selected and succeeded direct UDP pair, and an exact remote tuple", () => {
  for (const url of ["https://player.example.invalid.attacker.invalid/a", "http://player.example.invalid/a",
    "https://player.example.invalid:444/a", "blob:https://player.example.invalid/id"]) {
    assert.equal(analyze([create(url), ...snapshots().slice(1)]).matchedFacts, 0);
  }
  for (const options of [
    { transport: { selectedCandidatePairId: undefined } }, { pair: { state: "in-progress" } },
    { local: { candidateType: "relay" } }, { peer: { candidateType: "relay" } },
    { local: { protocol: "tcp" } }, { peer: { protocol: "tcp" } },
    { peer: { port: port + 1 } }, { peer: { address: "example.invalid" } },
    { peer: { address: "" } }, { peer: { address: "224.0.0.1" } },
    { local: { address: "192.0.2.9" } },
    { local: { candidateType: "srflx", relatedAddress: "192.0.2.9" } },
  ]) {
    assert.equal(analyze(snapshots(stats(500, 1400, options), stats(515, 1500, options))).matchedFacts, 0,
      JSON.stringify(options));
  }
  assert.equal(analyze(snapshots().slice(1)).matchedFacts, 0);
  assert.throws(() => analyze(snapshots(), routerFixture(), { ...scope, origin: frame }), /Invalid WebRTC scope/);
});

test("does not bridge a missing snapshot, time reversal, selected pair change or counter reset", () => {
  assert.equal(analyze([create(), getStats(before, stats(500, 1400))]).matchedFacts, 0);
  assert.equal(analyze([create(), getStats(before, stats(500, 1400)), getStats(before + 1, {}),
    getStats(after, stats(550, 1700))]).matchedFacts, 0);
  assert.equal(analyze([create(), getStats(after, stats(500, 1400)), getStats(before, stats(515, 1500)),
    getStats(before + 1, stats(530, 1600))]).matchedFacts, 0);
  const switched = stats(515, 1500);
  switched.transport.selectedCandidatePairId = "new-pair";
  switched["new-pair"] = switched.pair;
  for (const [at, value] of [
    [before - 1, stats(515, 1500)], [before, stats(515, 1500)], [before + 10_000.125, stats(515, 1500)],
    [after, stats(400, 1500)], [after, stats(500, 1400)], [after, switched],
    [after, stats(515, 1500, { transport: { selectedCandidatePairChanges: 5 } })],
    [after, stats(515, 1500, { transport: { selectedCandidatePairChanges: undefined } })],
  ]) {
    assert.equal(analyze([create(), getStats(before, stats(500, 1400)), getStats(at, value)]).matchedFacts, 0);
  }
  const withoutChanges = { transport: { selectedCandidatePairChanges: undefined } };
  assert.equal(analyze(snapshots(stats(500, 1400, withoutChanges), stats(515, 1500, withoutChanges))).matchedFacts, 1);
});

test("requires both snapshots in one poll interval, at or after a known connection start", () => {
  for (const edge of [poll - 300_000, poll]) {
    assert.equal(analyze([create(frame, pc, edge - 5_000), getStats(edge - 1, stats(500, 1400)),
      getStats(edge + 1, stats(515, 1500))]).matchedFacts, 0);
  }
  const report = routerFixture();
  const sample = report.traffic_evidence.flow_samples[32];
  sample.connection_start_utc = iso(before + 2);
  assert.equal(analyze(snapshots(), report).matchedFacts, 0);
  sample.connection_start_utc = iso(before - 2);
  assert.equal(analyze(snapshots(), report).matchedFacts, 1);
  sample.connection_start_utc = "invalid";
  assert.equal(analyze(snapshots(), report).matchedFacts, 0);
  delete sample.connection_start_utc;
  assert.equal(analyze(snapshots(), report).matchedFacts, 1);
  report.traffic_evidence.dns_queries = [];
  assert.equal(analyze(snapshots(), report).matchedFacts, 0);
});

test("normalizes IPv6 endpoints before matching the UDP tuple", () => {
  const report = routerFixture();
  for (const index of [0, 32]) {
    const row = report.traffic_facts[index], sample = report.traffic_evidence.flow_samples[index];
    row.destination = row.destination_ip = sample.remote_ip = "2001:db8::1";
  }
  const option = { peer: { address: "2001:0DB8:0:0:0000:0:0:0001" } };
  assert.equal(analyze(snapshots(stats(500, 1400, option), stats(515, 1500, option)), report).matchedFacts, 1);
});

test("rejects ambiguous router and browser matches", () => {
  const report = routerFixture();
  const row = report.traffic_facts[32], sample = report.traffic_evidence.flow_samples[32];
  const sample_id = "ambiguous-sample";
  report.traffic_facts.push({ ...row, sample_id, fact_id: "ambiguous-fact", dns_status: "shared" });
  report.traffic_evidence.flow_samples.push({ ...sample, sample_id });
  assert.equal(analyze(snapshots(), report).matchedFacts, 0);
  report.traffic_facts.pop();
  report.traffic_evidence.flow_samples.pop();
  sample.connections = row.connections = 2;
  assert.equal(analyze(snapshots(), report).matchedFacts, 0);
  assert.equal(analyze([
    ...snapshots(), create(frame, "other-peer", after), getStats(after + 200, stats(1, 1), "other-peer"),
    getStats(after + 500, stats(2, 2), "other-peer"),
  ]).matchedFacts, 0);
});

test("a competing peer from another origin disqualifies the same router flow in either order", () => {
  const otherPeer = "different-origin-peer";
  const competitor = (at, options) => [
    create("https://another.example.invalid/frame", otherPeer, at - 100),
    getStats(at, stats(0, 0, options), otherPeer),
    getStats(at + 250, stats(1, 1, options), otherPeer),
  ];
  assert.equal(analyze(competitor(before - 2_000)).matchedFacts, 0);
  assert.equal(analyze([...competitor(before - 2_000), ...snapshots()]).matchedFacts, 0);
  assert.equal(analyze([...snapshots(), ...competitor(after + 500)]).matchedFacts, 0);
  assert.equal(analyze([...competitor(poll - 300_001), ...snapshots()]).matchedFacts, 0);
  assert.equal(analyze([...snapshots(), ...competitor(after + 500, { local: { address: "192.0.2.9" } })])
    .matchedFacts, 1);
  assert.equal(analyze([...snapshots(), ...competitor(after + 500, { peer: { port: port + 1 } })])
    .matchedFacts, 1);
});

test("caps the evidence by direction, including multiple samples of one router flow", () => {
  for (const [up, down] of [[routerUp + 1, 0], [1, routerDown + 1]]) {
    assert.equal(analyze(snapshots(stats(0, 0), stats(up, down))).matchedFacts, 0);
  }
  assert.equal(analyze([...snapshots(stats(0, 0), stats(routerUp, 3)),
    getStats(after + 1, stats(routerUp + 1, 4))]).matchedFacts, 0);
  assert.deepEqual(analyze(snapshots(stats(0, 0), stats(routerUp, 0))).browserPayloadBytes,
    { up: routerUp, down: 0 });
});

test("handles a privacy-redacted local candidate as a weaker correlation", () => {
  for (const local of [{ address: "" }, { address: undefined }, { address: "private-local-name.local" },
    { candidateType: "srflx", address: "198.51.100.4" }]) {
    const option = { local };
    const result = analyze(snapshots(stats(500, 1400, option), stats(515, 1500, option)));
    assert.equal(result.redactedLocalAddressIntervals, 1);
    assert.equal(result.correlationConfidence, "operator_scope_tuple_time");
    const json = JSON.stringify(result);
    for (const privateValue of [scope.clientIp, remote, String(port), scope.origin, pc, local.address].filter(Boolean)) {
      assert.equal(json.includes(privateValue), false);
    }
  }
});

test("the library reports malformed dump JSON without private fragments", () => {
  const marker = "https://private-parser-marker.example.invalid";
  for (const text of [
    `RTCStatsDump\n{${marker}}`,
    `RTCStatsDump\n{"fileFormat":3}\n[${marker}]`,
  ]) {
    assert.throws(() => analyzeTrafficWebrtc(routerFixture(), text, scope), {
      message: "Invalid RTCStatsDump JSON",
    });
  }
});

test("CLI accepts plain and gzip files, rejects links and oversized inputs, and keeps errors generic", () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "traffic-webrtc-fixture-"));
  const cli = fileURLToPath(new URL("../modules/traffic-intelligence/bin/traffic-webrtc.mjs", import.meta.url));
  const scopePath = join(dir, "private-scope.json");
  const textPath = join(dir, "private-dump.txt");
  const gzipPath = join(dir, "private-dump.gz");
  const linkPath = join(dir, "private-link.txt");
  const text = dump(snapshots());
  const run = path => spawnSync(process.execPath, [cli, path, scopePath], {
    input: JSON.stringify(routerFixture()), encoding: "utf8", timeout: 5000,
  });
  const reject = path => {
    const result = run(path);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Expected a private RTCStatsDump file/);
    assert.equal(result.stderr.includes(dir), false);
    assert.equal(result.stderr.includes("redact-me"), false);
  };
  try {
    writeFileSync(scopePath, JSON.stringify(scope));
    writeFileSync(textPath, text);
    writeFileSync(gzipPath, gzipSync(text));
    for (const path of [textPath, gzipPath]) {
      const result = run(path);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.deepEqual(JSON.parse(result.stdout), analyze());
    }
    symlinkSync(textPath, linkPath);
    reject(linkPath);
    reject(dir);
    truncateSync(gzipPath, 128 * 1024 * 1024 + 1);
    reject(gzipPath);
    writeFileSync(gzipPath, 'RTCStatsDump\n{"fileFormat":3}\n["redact-me", bad]');
    reject(gzipPath);
    linkSync(textPath, join(dir, "private-hardlink.txt"));
    reject(textPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
