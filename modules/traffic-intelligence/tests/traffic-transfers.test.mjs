import test from "node:test";
import assert from "node:assert/strict";
import { trafficCoverage } from "../lib/traffic-coverage.mjs";
import { trafficDetails } from "../lib/traffic-details.mjs";
import { checkTrafficQuality } from "../lib/traffic-quality.mjs";

const MiB = 1024 ** 2, bulk = 41 * MiB;
const start = Date.parse("2026-02-01T10:00:00Z");
const at = i => new Date(start + 300_000 * i).toISOString();
const peer = "203.0.113.77", first = "192.0.2.10", second = "192.0.2.11";

function fixture({ polls = 3, proto = "tcp", port = 51413, dual = true, quiet = -1, fanout = true,
  client = first, change = () => {} } = {}) {
  const flow_samples = [], traffic_facts = [], flow_poll_counts = [];
  for (let i = 0; i < polls; i++) {
    const ts = at(i), before = flow_samples.length;
    function add(remote, p, protocol, device, main = false) {
      const id = "sample-" + flow_samples.length;
      const out = main ? MiB : 384, bytes = main ? bulk : 1408;
      const route_basis = protocol === "tcp" ? "default_direct" : "udp_direct";
      const route_source = protocol === "tcp" ? "ipset" : "policy";
      const common = { sample_id: id, client_ip: device, client_key: device, connections: 1,
        route: "Direct", route_basis, route_source, allocation_basis: "observed_delta" };
      const sample = { ...common, ts, status: "ok", source: "conntrack_event_delta", remote_ip: remote,
        remote_port: p, proto: protocol, total_bytes: bytes, out_bytes: out, in_bytes: bytes - out,
        stream_key: main ? "a1b2c3d4e5f60718" : undefined, connection_start_utc: at(0) };
      const row = { ...common, fact_id: "fact-" + id, evidence_level: "flow_sample", event_ts_utc: ts,
        traffic_class: "client", channel: "LAN", destination_kind: "ip", destination: remote, destination_ip: remote,
        destination_port: p, protocol, dns_status: "no_match", accounting_status: "ok", byte_confidence: "observed",
        sources: ["traffic-evidence", sample.source], bytes, bytes_up: out, bytes_down: bytes - out,
        via_vps_bytes: 0, direct_bytes: bytes, unknown_bytes: 0 };
      if (main) change(row, sample, i);
      traffic_facts.push(row);
      flow_samples.push(sample);
    }
    add(peer, port, proto, client, true);
    if (dual && !i) add(peer, port, proto === "tcp" ? "udp" : "tcp", client);
    if (fanout && i !== quiet) {
      for (let j = 1; j <= 36; j++) {
        const remote = "198.51.100." + j, p = j <= 6 ? 6881 : 30000 + j;
        add(remote, p, "udp", first);
        if (j >= 7 && j <= 18) add(remote, p, "tcp", first);
      }
    }
    add("203.0.113.35", 40100, "udp", second);
    flow_poll_counts.push({ ts, facts: flow_samples.length - before });
  }
  return { schema_version: 3, traffic_facts, generated_at: at(polls - 1), dns_links: [],
    source: { source_report: "traffic-evidence" },
    collector_metrics: { source_row_counts: { traffic_facts: traffic_facts.length,
      flow_samples: flow_samples.length, dns_links: 0, dns_queries: 0 } },
    traffic_evidence: { schema_version: 1, flow_samples, flow_poll_counts, dns_queries: [] } };
}

function types(report) {
  const result = trafficCoverage(report);
  const t = result.trafficTypes;
  assert.equal(t.typedBytes + t.tentativeBytes + t.unknownBytes, result.flowBytes);
  return t.byType;
}

for (const proto of ["tcp", "udp"]) test(proto + " peer transfer counts once, on the owning client only", () => {
  const f = fixture({ proto, polls: 9 });
  const detail = trafficDetails(), result = checkTrafficQuality(f, Date.parse(f.generated_at), detail);
  const c = result.coverage;
  assert.equal(result.polls, 9);
  assert.deepEqual(result.reasons, []);
  assert.equal(c.trafficTypes.byType.p2p_transfer.medium, 9 * bulk);
  assert.equal(c.trafficTypes.typedBytes, 9 * bulk);
  assert.equal(c.destinations.identifiedBytes, 0);
  assert.equal(c.applications.identifiedCatalogBytes, 0);
  assert.equal(result.destinationsPass, false);
  assert.equal(c.possibleP2pVideo.bytes, 0);
  const clients = Object.values(detail.finish(c).clients);
  assert.equal(clients.length, 2);
  assert.deepEqual(clients.map(v => v.typedBytes), [9 * bulk, 0]);
  assert.deepEqual(clients[0].types, [{ key: "p2p_transfer", confidence: "medium", bytes: 9 * bulk }]);
  assert.deepEqual(clients[1].types, []);
});

test("no peer credit from ports, sparse evidence, shared addresses or another client", () => {
  for (const opts of [{ polls: 2 }, { fanout: false }, { quiet: 1 }, { client: second }, { client: "0.0.0.0" },
    { port: 443 }, { port: 51820 }, { port: 8801 }, { port: 4500 }, { port: 65536 },
    { change(r,s,i) { if (i === 1) r.channel = "other"; } },
    { change(r,s,i) { if (i === 1) s.stream_key = "a".repeat(16); } },
    { change(r,s) { s.route = "VPS"; } },
    { change(r,s) { s.matched_ipset = "example"; } },
    { change(r,s) { s.connections = r.connections = 2; } },
    { change(r,s) { s.connection_start_utc = at(1); } },
    { change(r,s) { r.destination = r.destination_ip = s.remote_ip = "10.0.0.10"; } },
    { change(r) { r.traffic_class = "service_system"; } },
    { change(r) { r.dns_status = "shared"; } },
    { change(r,s) { s.name_source = "invalid"; } },
    { change(r,s) { s.total_bytes--; } }]) {
    assert.equal(types(fixture(opts)).p2p_transfer, undefined);
  }
});

test("two simultaneous bulk transports alone are not a small second-protocol observation", () => {
  const f = fixture();
  const r = f.traffic_facts[1], s = f.traffic_evidence.flow_samples[1];
  r.bytes = r.direct_bytes = s.total_bytes = bulk;
  r.bytes_down = s.in_bytes = bulk - r.bytes_up;
  assert.equal(types(f).p2p_transfer, undefined);
});

test("stripping conflicting names in the quality reader cannot turn a flow into a bare peer", () => {
  const f = fixture({ change(r) { r.dns_candidate_domains = ["example.invalid"]; } });
  const result = checkTrafficQuality(f, Date.parse(f.generated_at));
  assert.equal(result.coverage.trafficTypes.typedBytes, 0);
});

test("single quiet interval cannot claim a transfer or erase supported intervals", () => {
  const t = types(fixture({ polls: 5, quiet: 2 }));
  assert.equal(t.p2p_transfer.medium, bulk * 4);
  assert.equal(t.bulk_download.low, bulk);
});

test("tentative transfer, large TCP download and unrelated UDP stay outside typed totals", () => {
  const noDual = fixture({ dual: false });
  assert.equal(types(noDual).peer_candidate.low, bulk * 3);
  assert.equal(trafficCoverage(noDual).trafficTypes.typedBytes, 0);
  assert.equal(types(fixture({ fanout: false })).bulk_download.low, bulk * 3);
  assert.deepEqual(Object.keys(types(fixture({ fanout: false, proto: "udp" }))), ["unknown"]);
});

test("a VPN estimate needs adjacent UDP handshake evidence for this client and peer", () => {
  const make = client => fixture({ fanout: false, dual: false, proto: "udp", port: 4500, change(r,s,i) {
    if (i) return;
    r.destination_port = s.remote_port = 500;
    r.client_ip = r.client_key = s.client_ip = s.client_key = client;
    r.direct_bytes = r.bytes = s.total_bytes = 1024;
    r.bytes_up = r.bytes_down = s.in_bytes = s.out_bytes = 512;
  } });
  assert.equal(types(make(first)).vpn_possible.low, bulk);
  assert.equal(types(make(second)).vpn_possible, undefined);
  assert.equal(types(fixture({ proto: "udp", port: 4500 })).vpn_possible, undefined);
});

test("missing, corrupt or duplicate receipts and conflicting evidence cannot award the type", () => {
  for (const corrupt of [
    e => delete e.flow_poll_counts, e => e.flow_poll_counts[1].facts++,
    e => e.flow_poll_counts.push(e.flow_poll_counts[0]), e => e.flow_poll_counts[2].facts = 1200,
    e => e.flow_samples.push(e.flow_samples[0]), e => e.flow_samples.shift(),
    e => e.dns_queries.push({ event_type: "answer", status: "ok", client_ip: first, answer_ip: peer }),
    e => e.dns_queries.push({ event_type: "query", status: "ok", ts_source: "source_seconds",
      qtype: "A", client_ip: first, domain: "stun.example.invalid", ts: at(1) }),
  ]) {
    const f = fixture();
    corrupt(f.traffic_evidence);
    assert.equal(types(f).p2p_transfer, undefined);
  }
});

test("proved delivery and conferencing names take priority, suffix lookalikes receive no credit", () => {
  for (const [name, type] of [["zoom.us", "video_conferencing"], ["swcdn.apple.com", "software_download"],
    ["test.windowsupdate.com", "software_download"], ["windowsupdate.com.example.invalid", null]]) {
    const f = fixture({ change(r,s) {
      r.destination_kind = "domain";
      r.destination_confidence = "connection_host";
      r.destination = r.connection_host = s.connection_name = name;
      s.name_source = "flow_host";
      s.name_observed_utc = at(0);
    } });
    const t = types(f);
    if (type) assert.equal(t[type]?.medium, 3 * bulk, name);
    else assert.equal(t.software_download, undefined);
    assert.equal(t.p2p_transfer, undefined);
  }
});
