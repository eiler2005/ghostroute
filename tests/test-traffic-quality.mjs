import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { possibleP2pVideoFactIds, trafficCoverage } from "../modules/traffic-intelligence/lib/traffic-coverage.mjs";
import { checkTrafficQuality, observedInterval, observedLabHour } from "../modules/traffic-intelligence/lib/traffic-quality.mjs";
import { classifyAppFamily, isClientAppMatch } from "../modules/traffic-intelligence/lib/app-family.mjs";

const exporter = fileURLToPath(new URL("../modules/traffic-observatory/bin/traffic-facts", import.meta.url));
const now = Date.parse("2026-03-16T08:42:00.000Z");
const client = "192.0.2.10";
const hash = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex");
const iso = ms => new Date(ms).toISOString();
const belowTarget = [7_031_250, 2_343_750, 3_125_000];
const atTarget = [8_000_000, 2_000_000, 2_500_000];

// Each poll has three independent destinations. A fresh address per poll keeps
// the DNS correlation window from linking answers across test cases.
function report({ bytes = () => atTarget, omit = [], lag = 0, shared, continued = false, domain = "fixture.googlevideo.com", polls = 9 } = {}) {
  const flow_samples = [], dns_queries = [];
  for (let poll = 0; poll < polls; poll++) {
    if (omit.includes(poll)) continue;
    const time = now - lag - 60_000 - (polls - 1 - poll) * 300_000;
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

test("accounting mode compares one finished pilot with aligned v3 minute edges", () => {
  const command = fileURLToPath(new URL("../modules/traffic-intelligence/bin/ram-compare.mjs", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "ram-accounting-"));
  const pilotFile = join(directory, "pilot"), input = join(directory, "facts");
  const poll0 = now / 1000 - 60 - 8 * 300;
  const minutes = (n, d, up, down) => Array.from({ length: n }, () => [d, up, down]);
  function pilot(spec, start, overrides = {}) {
    const rows = [];
    let t = start, up = 0, down = 0;
    for (const [d, u, dn] of spec) { rows.push([t, t + d, u, dn]); t += d; up += u; down += dn; }
    return { start, sample_start: start, sample_end: t, updated: t + 6, observed_s: t - start,
      status: "finished", reason: "complete", diagnostic_only: true, accounting_only: true,
      windows: rows.length, wan_windows: rows.length, gaps: 0, missing: 0, host_losses: 0,
      quic_enabled: true, host_active: true, tls_active: true, host_partial_windows: 0,
      accounting_intervals: rows,
      bytes: { measured: up + down, up, down, tcp: up + down, unnamed_tcp: up + down }, ...overrides };
  }
  function run(value, data = boundary) {
    writeFileSync(pilotFile, JSON.stringify(value));
    writeFileSync(input, JSON.stringify(data));
    const fd = openSync(input, "r");
    try {
      return spawnSync(process.execPath, [command, "--accounting", pilotFile],
        { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 10_000 });
    } finally {
      closeSync(fd);
    }
  }
  const clean = [...minutes(5, 60, 1, 999), ...minutes(40, 60, 6, 2_499_994), ...minutes(5, 60, 2, 1998)];
  const base = pilot(clean, poll0 - 300);
  try {
    const result = run(base);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      diagnosticOnly: true, sameFlowPopulation: false, polls: 8, windows: 40, omittedMinutes: 10,
      start: poll0, end: poll0 + 2400, leftSkewS: 0, rightSkewS: 0,
      pilot: { up: 240, down: 99_999_760 }, facts: { up: 240, down: 99_999_760 },
      pilotSurplusBeyondTiming: { up: 0, down: 0 },
    });
    assert.doesNotMatch(result.stdout, /192\.0\.2\.|198\.51\.100\.|googlevideo|pass/i);
    // Partial edges: the pilot may extend past the polls, or cover only some of them.
    const short = JSON.parse(run(pilot(minutes(25, 60, 6, 2_499_994), poll0 + 600)).stdout);
    assert.deepEqual([short.polls, short.windows, short.omittedMinutes, short.start, short.end],
      [5, 25, 0, poll0 + 600, poll0 + 2100]);
    assert.deepEqual(short.facts, { up: 150, down: 62_499_850 });
    const trimmed = JSON.parse(run(base, report({ omit: [0] })).stdout);
    assert.deepEqual([trimmed.polls, trimmed.windows, trimmed.omittedMinutes, trimmed.start],
      [7, 35, 15, poll0 + 300]);
    // An exact 30s tie picks the earlier edge, and the inclusive bound still aligns.
    const tied = JSON.parse(run(pilot(clean, poll0 - 270)).stdout);
    assert.deepEqual([tied.windows, tied.start, tied.leftSkewS, tied.rightSkewS], [40, poll0 - 30, 30, 30]);
    // Drifted minute edges: surplus subtracts one whole first and last minute.
    const skewed = pilot([...minutes(4, 60, 1, 999), [56, 1, 999],
      ...minutes(8, 61, 10, 3_499_990), ...minutes(32, 60, 10, 3_499_990),
      ...minutes(5, 60, 2, 1998)], poll0 - 300);
    const skew = JSON.parse(run(skewed).stdout);
    assert.deepEqual([skew.leftSkewS, skew.rightSkewS, skew.windows, skew.omittedMinutes], [4, -4, 40, 10]);
    assert.deepEqual(skew.pilot, { up: 400, down: 139_999_600 });
    assert.deepEqual(skew.facts, { up: 240, down: 99_999_760 });
    assert.deepEqual(skew.pilotSurplusBeyondTiming, { up: 140, down: 32_999_860 });
    // Pressure minutes stay in the interval list and in both directional sums.
    const pressured = clean.map((m, i) => i >= 15 && i < 18 ? [60, m[1] + 1_000_000, m[2]] : m);
    const press = JSON.parse(run(pilot(pressured, poll0 - 300, { comparison: { pressure_minutes: 3 } })).stdout);
    assert.equal(press.pilot.up, 3_000_240);
    assert.deepEqual(press.pilotSurplusBeyondTiming, { up: 3_000_000, down: 0 });
    // A duration finish tolerates up to 75s of publication lag, nothing more.
    assert.equal(run({ ...base, reason: "duration", updated: base.sample_end + 75 }).status, 0);
    assert.equal(run({ ...base, reason: "duration", updated: base.sample_end + 76 }).status, 1);
    assert.equal(run({ ...base, updated: base.sample_end + 16 }).status, 1);
    assert.equal(run({ ...base, start: base.sample_start + 16 }).status, 1);
    const lagged = JSON.parse(run(base, report({ lag: 12_000 })).stdout);
    assert.deepEqual([lagged.leftSkewS, lagged.rightSkewS], [-12, -12]);
    assert.deepEqual(lagged.pilotSurplusBeyondTiming, { up: 0, down: 0 });
    for (const mutate of [
      p => { p.accounting_intervals[10][2]++; },
      p => { p.accounting_intervals[10][3]--; },
      p => { p.accounting_intervals[10][1]++; },
      p => { p.accounting_intervals[10][1] = p.accounting_intervals[10][0] + 55; },
      p => { p.accounting_intervals[10][1] = p.accounting_intervals[10][0] + 65; },
      p => { p.accounting_intervals[10][2] = -1; },
      p => { p.accounting_intervals[10][2] = 1.5; },
      p => { p.accounting_intervals[10].pop(); },
      p => { p.accounting_intervals.pop(); },
      p => { p.sample_end++; },
      p => { delete p.sample_start; },
      p => { delete p.sample_end; },
      p => { p.gaps = 1; },
      p => { p.missing = 1; },
      p => { p.diagnostic_only = false; },
      p => { p.accounting_only = false; },
      p => { p.accounting_minutes = 120; },
      p => { p.status = "trial"; },
      p => { p.reason = "stopped"; },
    ]) {
      const bad = structuredClone(base);
      mutate(bad);
      assert.equal(run(bad).status, 1, String(mutate));
    }
    const wide = pilot([...minutes(5, 60, 1, 999), ...minutes(40, 60, 6, 2_499_994),
      ...minutes(46, 60, 2, 1998)], poll0 - 300);
    assert.equal(run(wide).status, 1);
    assert.equal(run({ ...wide, accounting_minutes: 180 }).status, 0);
    const tooWide = pilot([...minutes(5, 60, 1, 999), ...minutes(40, 60, 6, 2_499_994),
      ...minutes(136, 60, 2, 1998)], poll0 - 300);
    assert.equal(run({ ...tooWide, accounting_minutes: 180 }).status, 1);
    // The opt-in hour accepts a complete clean 60-minute run, including a duration finish.
    const hour = pilot([...minutes(5, 60, 1, 999), ...minutes(40, 60, 6, 2_499_994),
      ...minutes(15, 60, 2, 1998)], poll0 - 300);
    const hour60 = { ...hour, accounting_minutes: 60 };
    const hourly = JSON.parse(run(hour60).stdout);
    assert.deepEqual([hourly.polls, hourly.windows, hourly.omittedMinutes], [8, 40, 20]);
    assert.equal(run({ ...hour60, reason: "duration", updated: hour.sample_end + 75 }).status, 0);
    assert.equal(run({ ...hour60, reason: "duration", updated: hour.sample_end + 76 }).status, 1);
    // Anything past 60 minutes is refused even when the report is otherwise valid.
    const overHour = pilot([...minutes(5, 60, 1, 999), ...minutes(40, 60, 6, 2_499_994),
      ...minutes(16, 60, 2, 1998)], poll0 - 300);
    assert.equal(run({ ...overHour, accounting_minutes: 60 }).status, 1);
    assert.equal(run({ ...wide, accounting_minutes: 60 }).status, 1);
    assert.equal(run(pilot(minutes(10, 60, 6, 2_499_994), poll0 - 3600)).status, 1);
    assert.equal(run(pilot(minutes(9, 60, 6, 2_499_994), poll0 - 300)).status, 1);
    assert.equal(run(base, report({ omit: [4] })).status, 1);
    assert.equal(run(base, "not-json").status, 1);
    const duplicate = structuredClone(boundary);
    duplicate.traffic_evidence.flow_samples.push(duplicate.traffic_evidence.flow_samples[18]);
    duplicate.collector_metrics.source_row_counts.flow_samples++;
    assert.equal(run(base, duplicate).status, 1);
    const badAnchor = structuredClone(boundary);
    const anchorSamples = badAnchor.traffic_evidence.flow_samples;
    anchorSamples[0].sample_id = anchorSamples[3].sample_id;
    assert.equal(run(base, badAnchor).status, 1);
    const shifted = structuredClone(boundary);
    const from = iso(now - 60_000 - 4 * 300_000), to = iso(now - 60_000 - 4 * 300_000 + 31_000);
    for (const s of shifted.traffic_evidence.flow_samples) if (s.ts === from) s.ts = to;
    for (const f of shifted.traffic_facts) if (f.event_ts_utc === from) f.event_ts_utc = to;
    assert.equal(run(base, shifted).status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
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

test("transport coverage reconciles flow, identified and catalog bytes", () => {
  const sample = boundary.traffic_evidence.flow_samples[0];
  const named = boundary.traffic_facts.find(row => row.sample_id === sample.sample_id);
  const domain = named.dns_qname;
  const unknown = { destination_kind: "ip", dns_status: "no_match", dns_qname: "" };
  const flow = (fact_id, protocol, bytes, fields) => ({ ...named, fact_id, protocol, bytes, ...fields });
  const catalogTcp = flow("catalog-tcp", "tcp", 40);
  const data = {
    schema_version: 3,
    traffic_facts: [
      catalogTcp, { ...catalogTcp }, { ...catalogTcp, fact_id: "counter", evidence_level: "connection_event" },
      flow("background", "tcp", 20, { traffic_class: "service_background" }),
      flow("unknown-tcp", "tcp", 40, unknown),
      flow("host-udp", "udp", 30, { dns_status: "no_match", dns_qname: "",
        destination: domain, connection_host: domain, destination_confidence: "connection_host" }),
      flow("unknown-udp", "udp", 30, unknown),
      flow("unknown-other", "icmp", 25, unknown),
    ],
    traffic_evidence: { flow_samples: [{ ...sample, name_source: "flow_host",
      connection_name: domain, name_observed_utc: sample.ts }] },
  };
  const coverage = trafficCoverage(data);
  assert.deepEqual(coverage.byTransport, {
    tcp: { flowBytes: 100, identifiedBytes: 60, identifiedPct: 60, identifiedCatalogBytes: 40, ofIdentifiedPct: 66.7 },
    udp: { flowBytes: 60, identifiedBytes: 30, identifiedPct: 50, identifiedCatalogBytes: 30, ofIdentifiedPct: 100 },
    other: { flowBytes: 25, identifiedBytes: 0, identifiedPct: 0, identifiedCatalogBytes: 0, ofIdentifiedPct: null },
  });
  const sum = field => Object.values(coverage.byTransport).reduce((total, entry) => total + entry[field], 0);
  assert.equal(sum("flowBytes"), coverage.flowBytes);
  assert.equal(sum("identifiedBytes"), coverage.destinations.identifiedBytes);
  assert.equal(sum("identifiedCatalogBytes"), coverage.applications.identifiedCatalogBytes);
  assert.deepEqual(coverage.unidentified.byTransport, { tcp: 40, udp: 30, other: 25 });

  const empty = trafficCoverage(data, { since: now });
  assert.deepEqual(empty.byTransport.tcp, {
    flowBytes: 0, identifiedBytes: 0, identifiedPct: null, identifiedCatalogBytes: 0, ofIdentifiedPct: null,
  });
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
    stunFanout: { bytes: 0, clientPolls: 0 },
    byEvidence: { startAndAnswer: 2_500_000, startOnly: 0, answerOnly: 17_500_000, neither: 2_500_000 },
  });
  assert.equal(result.status, "pass");
  assert.equal(result.coverage.destinations.identifiedPct, 80);
  assert.deepEqual(result.destinationGap, {
    missingBytes: 0, upperBoundBytes: 110_000_000, needsNewEvidence: false,
  });
  assert.doesNotMatch(JSON.stringify(result), /192\.0\.2\.|198\.51\.100\.|googlevideo/);
});

test("STUN query fanout counts only unique unnamed UDP facts from an eligible client poll", () => {
  const facts = Array.from({ length: 32 }, (_, i) => ({
    fact_id: `fanout-${i}`, evidence_level: "flow_sample", event_ts_utc: iso(now), bytes: 10,
    channel: "private-fixture-channel", client_key: "private-fixture-client", client_ip: client, protocol: "udp",
    destination_kind: "ip", destination_ip: `198.51.100.${i + 1}`, dns_status: "no_match",
  }));
  const query = { event_type: "query", status: "ok", qtype: "AAAA", ts_source: "source_seconds",
    ts: iso(now), client_ip: client, domain: "stun42.private-fixture.example" };
  const answer = { event_type: "answer", status: "ok", client_ip: client, answer_ip: facts[31].destination_ip };
  const read = (rows = facts, dns = [query]) => trafficCoverage({
    schema_version: 3, traffic_facts: rows, traffic_evidence: { dns_queries: dns },
  });
  const metric = (rows, dns) => read(rows, dns).unidentified.udp.stunFanout;
  const zero = { bytes: 0, clientPolls: 0 }, one = { bytes: 320, clientPolls: 1 };
  const coverage = read();
  assert.deepEqual(coverage.unidentified.udp.stunFanout, one);
  assert.deepEqual(metric(facts, []), zero);
  assert.equal(trafficCoverage({ schema_version: 3, traffic_facts: facts }).unidentified.udp.stunFanout, null);
  const { stunFanout: _fanout, ...udp } = coverage.unidentified.udp;
  const { stunFanout: _empty, ...udpWithoutQuery } = read(facts, []).unidentified.udp;
  assert.deepEqual(udp, udpWithoutQuery);
  assert.equal(coverage.flowBytes, 320);
  assert.equal(coverage.destinations.identifiedBytes, 0);
  assert.equal(coverage.applications.attributedBytes, 0);
  assert.doesNotMatch(JSON.stringify(coverage), /192\.0\.2\.|198\.51\.100\.|private-fixture/);

  const repeat = { ...facts[0], fact_id: "another-flow-same-address" };
  assert.deepEqual(metric([...facts.slice(0, 31), repeat, facts[0]]), zero);
  assert.deepEqual(metric([...facts, repeat, facts[0]]), { bytes: 330, clientPolls: 1 });
  assert.deepEqual(metric([...facts.slice(0, 31), { ...facts[31], destination_ip: "invalid-address" }]), zero);
  const ipv6 = [...facts.slice(0, 30),
    { ...facts[30], destination_ip: "2001:db8::1" }, { ...facts[31], destination_ip: "2001:0db8:0:0:0:0:0:1" }];
  assert.deepEqual(metric(ipv6), zero);
  assert.deepEqual(metric(facts, [query, answer]), zero);
  assert.deepEqual(metric(facts, [query, { ...answer, client_ip: "192.0.2.99" }]), one);

  for (const change of [{ channel: "other" }, { client_key: "other" }, { client_ip: "192.0.2.99" },
    { event_ts_utc: iso(now - 1_000) }]) {
    assert.deepEqual(metric(facts.map((row, i) => i >= 16 ? { ...row, ...change } : row)), zero);
  }
  const earlier = facts.map(row => ({ ...row, fact_id: `${row.fact_id}-earlier`, event_ts_utc: iso(now - 1_000) }));
  assert.deepEqual(metric([...earlier, ...facts]), one);
  assert.deepEqual(metric([...earlier, ...facts], [{ ...query, ts: iso(now - 1_000) }]),
    { bytes: 640, clientPolls: 2 });
  assert.deepEqual(metric(facts, [{ ...query, qtype: "A", domain: "STUN.Example.", ts: iso(now - 299_999),
    ts_source: "source_timestamp" }, { ...query, ts: iso(now + 1) }]), one);
  for (const change of [
    { ts: iso(now - 300_000) }, { ts: iso(now + 1) }, { ts: "invalid" }, { ts: iso(now).slice(0, -1) },
    { client_ip: "192.0.2.99" }, { domain: "stunner.example" }, { domain: "stun1-other.example" },
    { domain: "other.stun2.example" }, { domain: "stun..example" }, { domain: "stun.example\n" },
    { ts_source: "snapshot_approx" },
    { status: "error" }, { event_type: "answer" }, { qtype: "invalid" }, { answer_ip: facts[0].destination_ip },
  ]) {
    assert.deepEqual(metric(facts, [{ ...query, ...change }]), zero, JSON.stringify(change));
  }
});

const noP2pVideo = { confidence: "low", bytes: 0, upBytes: 0, downBytes: 0, ofAllPct: 0, clientPolls: 0 };
const p2pFlowBytes = 256 * 1024;
const p2pFirstPoll = now - 660_000;

function p2pFixture(offsets = [0, 300_000]) {
  const traffic_facts = [], flow_samples = [], dns_queries = [];
  for (const [poll, offset] of offsets.entries()) {
    const ts = iso(p2pFirstPoll + offset);
    dns_queries.push({
      id: `p2p-query-${poll}`, ts, client_ip: client, event_type: "query", status: "ok", qtype: "A",
      ts_source: "source_seconds", domain: "stun42.private-fixture.example",
    });
    for (let peer = 0; peer < 32; peer++) {
      const sample_id = `p2p-sample-${poll}-${peer}`;
      const ip = `203.0.113.${peer + 1}`;
      const bytes = peer < 4 ? p2pFlowBytes : 10;
      const up = peer < 4 ? 1024 : 0;
      flow_samples.push({
        sample_id, ts, client_ip: client, remote_ip: ip, remote_port: "54700", proto: "udp",
        source: "conntrack_connection_delta", status: "ok", allocation_basis: "observed_delta",
        out_bytes: up, in_bytes: bytes - up, total_bytes: bytes, connections: 1,
      });
      traffic_facts.push({
        fact_id: `p2p-fact-${poll}-${peer}`, sample_id, event_ts_utc: ts, evidence_level: "flow_sample",
        client_ip: client, client_key: client, channel: "Home Wi-Fi/LAN", protocol: "udp",
        destination: ip, destination_ip: ip, destination_port: "54700", destination_kind: "ip", dns_status: "no_match",
        bytes, bytes_up: up, bytes_down: bytes - up, route: "Unknown", unknown_bytes: bytes,
        via_vps_bytes: 0, direct_bytes: 0, accounting_status: "ok", allocation_basis: "observed_delta",
        byte_confidence: "observed", connections: 1, sources: ["traffic-evidence", "conntrack_connection_delta"],
      });
    }
  }
  return { schema_version: 3, traffic_facts, traffic_evidence: { flow_samples, dns_queries } };
}

test("possible P2P video sums only paired bidirectional rows and keeps private identifiers out of coverage", () => {
  const data = p2pFixture([0, 270_000, 600_000]);
  // The flow minimum is inclusive. Keep each poll at exactly 1 MiB.
  for (let index = 0; index < data.traffic_facts.length; index += 32) {
    for (const [offset, bytes] of [[0, 64 * 1024], [1, 448 * 1024]]) {
      Object.assign(data.traffic_facts[index + offset], { bytes, bytes_down: bytes - 1024, unknown_bytes: bytes });
      Object.assign(data.traffic_evidence.flow_samples[index + offset], { total_bytes: bytes, in_bytes: bytes - 1024 });
    }
  }
  const bytes = 12 * p2pFlowBytes, upBytes = 12 * 1024;
  const expectedIds = new Set(data.traffic_facts.filter((_, n) => n % 32 < 4).map(f => f.fact_id));
  data.traffic_facts.push({ ...data.traffic_facts[0], fact_id: "unrelated-tcp", sample_id: "unrelated-tcp",
    protocol: "tcp", bytes });
  const coverage = trafficCoverage(data);
  assert.deepEqual(coverage.possibleP2pVideo, {
    confidence: "low", bytes, upBytes, downBytes: bytes - upBytes, ofAllPct: 50, clientPolls: 3,
  });
  assert.deepEqual(coverage.unidentified.udp.stunFanout, { bytes: bytes + 84 * 10, clientPolls: 3 });
  assert.equal(coverage.flowBytes, 2 * bytes + 84 * 10);
  assert.equal(coverage.destinations.identifiedBytes, 0);
  assert.equal(coverage.applications.attributedBytes, 0);
  assert.equal(coverage.trafficTypes.byType.possible_p2p_video.low, coverage.possibleP2pVideo.bytes);
  assert.equal(coverage.trafficTypes.typedBytes, 0);
  assert.equal(coverage.trafficTypes.tentativeBytes, bytes);
  assert.doesNotMatch(JSON.stringify(coverage), /203\.0\.113\.|192\.0\.2\.|private-fixture|Wi-Fi|p2p-(?:fact|sample)/);
  assert.deepEqual(possibleP2pVideoFactIds(data), expectedIds);
  const since = p2pFirstPoll + 270_001;
  assert.deepEqual(trafficCoverage(data, { since }).possibleP2pVideo, noP2pVideo);
  assert.deepEqual(possibleP2pVideoFactIds(data, { since }), new Set());
});

test("possible P2P video requires successive qualifying polls from the same channel, client and address", () => {
  for (const offsets of [[0], [0, 269_999], [0, 330_001], [0, 600_000], [0, 150_000, 300_000]]) {
    assert.deepEqual(trafficCoverage(p2pFixture(offsets)).possibleP2pVideo, noP2pVideo);
  }
  for (const key of ["client_key", "channel", "client_ip"]) {
    const data = p2pFixture();
    for (const fact of data.traffic_facts.slice(32)) fact[key] = "192.0.2.99";
    if (key === "client_key" || key === "client_ip") {
      for (const sample of data.traffic_evidence.flow_samples.slice(32)) sample[key] = "192.0.2.99";
    }
    if (key === "client_ip") data.traffic_evidence.dns_queries[1][key] = "192.0.2.99";
    const coverage = trafficCoverage(data);
    assert.equal(coverage.unidentified.udp.stunFanout.clientPolls, 2);
    assert.deepEqual(coverage.possibleP2pVideo, noP2pVideo, key);
  }
  const interrupted = p2pFixture([0, 150_000, 300_000]);
  // The middle poll is present for the device but contains only one small flow.
  interrupted.traffic_facts.splice(33, 31);
  interrupted.traffic_evidence.flow_samples.splice(33, 31);
  const coverage = trafficCoverage(interrupted);
  assert.equal(coverage.unidentified.udp.stunFanout.clientPolls, 2);
  assert.deepEqual(coverage.possibleP2pVideo, noP2pVideo);
  const noSameClientStun = p2pFixture();
  noSameClientStun.traffic_evidence.dns_queries[1].client_ip = "192.0.2.99";
  assert.equal(trafficCoverage(noSameClientStun).unidentified.udp.stunFanout.clientPolls, 1);
  assert.deepEqual(trafficCoverage(noSameClientStun).possibleP2pVideo, noP2pVideo);
  const narrowFanout = p2pFixture();
  narrowFanout.traffic_facts.pop();
  assert.equal(trafficCoverage(narrowFanout).unidentified.udp.stunFanout.clientPolls, 1);
  assert.deepEqual(trafficCoverage(narrowFanout).possibleP2pVideo, noP2pVideo);
});

test("possible P2P video requires a fresh STUN query for each poll in a run", () => {
  const overlap = p2pFixture([0, 270_000]);
  const [firstQuery, nextQuery] = overlap.traffic_evidence.dns_queries;
  for (const offset of [-1, 0]) {
    overlap.traffic_evidence.dns_queries = [{ ...firstQuery, ts: iso(p2pFirstPoll + offset) }];
    const coverage = trafficCoverage(overlap);
    assert.equal(coverage.unidentified.udp.stunFanout.clientPolls, 2);
    assert.deepEqual(coverage.possibleP2pVideo, noP2pVideo);
    assert.deepEqual(possibleP2pVideoFactIds(overlap), new Set());
  }
  overlap.traffic_evidence.dns_queries.push({ ...nextQuery, ts: iso(p2pFirstPoll + 1) });
  assert.equal(trafficCoverage(overlap).possibleP2pVideo.clientPolls, 2);

  const chain = p2pFixture([0, 270_000, 540_000, 810_000]);
  const [missing] = chain.traffic_evidence.dns_queries.splice(2, 1);
  let coverage = trafficCoverage(chain);
  assert.equal(coverage.unidentified.udp.stunFanout.clientPolls, 4);
  assert.equal(coverage.possibleP2pVideo.clientPolls, 2);
  assert.equal(coverage.possibleP2pVideo.bytes, 2 * 1024 * 1024);
  assert.deepEqual(possibleP2pVideoFactIds(chain),
    new Set(chain.traffic_facts.slice(0, 64).filter((_, n) => n % 32 < 4).map(row => row.fact_id)));
  chain.traffic_evidence.dns_queries.push(missing);
  assert.equal(trafficCoverage(chain).possibleP2pVideo.clientPolls, 4);

  const wideStep = p2pFixture([0, 330_000]);
  wideStep.traffic_evidence.dns_queries[1].ts = iso(p2pFirstPoll + 30_000);
  coverage = trafficCoverage(wideStep);
  assert.equal(coverage.unidentified.udp.stunFanout.clientPolls, 1);
  assert.deepEqual(coverage.possibleP2pVideo, noP2pVideo);
  wideStep.traffic_evidence.dns_queries[1].ts = iso(p2pFirstPoll + 30_001);
  assert.equal(trafficCoverage(wideStep).possibleP2pVideo.clientPolls, 2);
});

test("possible P2P video requires a valid client address and observed v3 accounting", () => {
  const badAddress = p2pFixture();
  for (const rows of [badAddress.traffic_facts, badAddress.traffic_evidence.flow_samples,
    badAddress.traffic_evidence.dns_queries]) {
    for (const row of rows) row.client_ip = "not-an-address";
  }
  assert.deepEqual(trafficCoverage(badAddress).possibleP2pVideo, noP2pVideo);

  for (const [fact, sample] of [
    [{}, { status: undefined }], [{ accounting_status: undefined }], [{ accounting_status: "corrected" }],
    [{ byte_confidence: "estimated" }], [{ allocation_basis: "estimated" }],
    [{ sources: ["other", "conntrack_connection_delta"] }], [{ sources: ["traffic-evidence", "unverified"] }],
    [{ unknown_bytes: p2pFlowBytes + 1 }], [{ unknown_bytes: -1, direct_bytes: p2pFlowBytes + 1 }],
    [{ route: "Direct" }], [{ connections: 2 }],
  ]) {
    const data = p2pFixture();
    Object.assign(data.traffic_facts[0], fact);
    Object.assign(data.traffic_evidence.flow_samples[0], sample);
    const coverage = trafficCoverage(data);
    assert.equal(coverage.unidentified.udp.stunFanout.clientPolls, 2);
    assert.deepEqual(coverage.possibleP2pVideo, noP2pVideo, String(Object.keys(fact)));
    assert.deepEqual(possibleP2pVideoFactIds(data), new Set());
  }
});

test("possible P2P video rejects ambiguous, answered, background, duplicated and inconsistent flow evidence", () => {
  for (const [changeFact, changeSample] of [
    [{ traffic_class: "service_system" }], [{ traffic_class: "service_background" }],
    [{ dns_status: "shared" }], [{ dns_qname: "private-fixture.example" }], [{ sni: "private-fixture.example" }],
    [{ connection_host: "private-fixture.example" }], [{ destination: "private-fixture.example" }],
    [{ sample_id: "missing" }], [{ bytes_down: p2pFlowBytes }], [{ bytes_up: 1 }, { out_bytes: 1 }],
    [{ bytes_up: 0, bytes_down: p2pFlowBytes }, { out_bytes: 0, in_bytes: p2pFlowBytes }],
    [{ bytes_up: p2pFlowBytes, bytes_down: 0 }, { out_bytes: p2pFlowBytes, in_bytes: 0 }],
    [{ bytes: p2pFlowBytes - 1, bytes_down: p2pFlowBytes - 1025 }, { total_bytes: p2pFlowBytes - 1, in_bytes: p2pFlowBytes - 1025 }],
    [{}, { proto: "tcp" }], [{}, { remote_ip: "203.0.113.254" }], [{}, { remote_port: "54701" }],
    [{}, { client_ip: "192.0.2.99" }], [{}, { client_key: "192.0.2.99" }], [{}, { ts: iso(now) }],
    [{}, { total_bytes: p2pFlowBytes + 1 }], [{}, { out_bytes: 1023 }], [{}, { in_bytes: p2pFlowBytes }],
    [{}, { status: "error" }], [{}, { name_source: "invalid" }], [{}, { name_source: "garbled" }],
    [{}, { connection_name: "private-fixture.example" }],
  ]) {
    const data = p2pFixture();
    Object.assign(data.traffic_facts[0], changeFact);
    Object.assign(data.traffic_evidence.flow_samples[0], changeSample);
    assert.deepEqual(trafficCoverage(data).possibleP2pVideo, noP2pVideo, JSON.stringify([changeFact, changeSample]));
  }
  for (const change of [
    data => data.traffic_evidence.flow_samples.push({ ...data.traffic_evidence.flow_samples[0] }),
    data => data.traffic_facts.push({ ...data.traffic_facts[0], fact_id: "duplicate-sample" }),
    data => data.traffic_facts.push({ ...data.traffic_facts[0] }),
    data => data.traffic_facts[1].fact_id = data.traffic_facts[0].fact_id,
    data => data.traffic_evidence.dns_queries.push({
      event_type: "answer", status: "ok", client_ip: client, answer_ip: data.traffic_facts[0].destination_ip,
    }),
    data => {
      // The four high-volume rows use only three distinct IPs. The noise keeps fanout above its threshold.
      data.traffic_facts[0].destination = data.traffic_facts[0].destination_ip = "203.0.113.2";
      data.traffic_evidence.flow_samples[0].remote_ip = "203.0.113.2";
      data.traffic_facts.push({ ...data.traffic_facts[5], fact_id: "extra-noise", sample_id: "extra-noise",
        destination: "203.0.113.254", destination_ip: "203.0.113.254" });
      assert.equal(trafficCoverage(data).unidentified.udp.stunFanout.clientPolls, 2);
    },
  ]) {
    const data = p2pFixture();
    change(data);
    assert.deepEqual(trafficCoverage(data).possibleP2pVideo, noP2pVideo);
  }
  const anotherSpelling = p2pFixture();
  anotherSpelling.traffic_facts[0].destination = anotherSpelling.traffic_facts[0].destination_ip = "2001:db8::1";
  anotherSpelling.traffic_evidence.flow_samples[0].remote_ip = "2001:db8::1";
  assert.equal(trafficCoverage(anotherSpelling).possibleP2pVideo.clientPolls, 2);
  anotherSpelling.traffic_evidence.dns_queries.push({
    event_type: "answer", status: "ok", client_ip: client, answer_ip: "2001:0db8:0:0:0:0:0:1",
  });
  assert.equal(trafficCoverage(anotherSpelling).unidentified.udp.stunFanout.clientPolls, 2);
  assert.deepEqual(trafficCoverage(anotherSpelling).possibleP2pVideo, noP2pVideo);
});

test("possible P2P video distinguishes missing evidence and leaves the release result unchanged", () => {
  for (const key of ["flow_samples", "dns_queries"]) {
    const data = p2pFixture();
    data.traffic_evidence[key] = [];
    assert.deepEqual(trafficCoverage(data).possibleP2pVideo, noP2pVideo);
    delete data.traffic_evidence[key];
    assert.equal(trafficCoverage(data).possibleP2pVideo, null, key);
  }
  const data = structuredClone(boundary), added = p2pFixture();
  data.traffic_facts.push(...added.traffic_facts);
  data.traffic_evidence.flow_samples.push(...added.traffic_evidence.flow_samples);
  data.traffic_evidence.dns_queries.push(...added.traffic_evidence.dns_queries);
  Object.assign(data.collector_metrics.source_row_counts, {
    traffic_facts: data.traffic_facts.length, flow_samples: data.traffic_evidence.flow_samples.length,
    dns_queries: data.traffic_evidence.dns_queries.length,
  });
  const result = checkTrafficQuality(data, now);
  assert.equal(result.status, "pass");
  assert.equal(result.coverage.possibleP2pVideo.clientPolls, 2);
  // Removing the bidirectional pattern alone leaves every other diagnostic and release field intact.
  for (const row of added.traffic_facts) [row.bytes_up, row.bytes_down] = [row.bytes, 0];
  for (const row of added.traffic_evidence.flow_samples) [row.out_bytes, row.in_bytes] = [row.total_bytes, 0];
  const changed = checkTrafficQuality(data, now);
  assert.equal(changed.coverage.trafficTypes.tentativeBytes, 0);
  assert.equal(changed.coverage.trafficTypes.unknownBytes,
    result.coverage.trafficTypes.unknownBytes + result.coverage.trafficTypes.tentativeBytes);
  assert.deepEqual(changed, { ...result, coverage: { ...result.coverage, possibleP2pVideo: noP2pVideo,
    trafficTypes: changed.coverage.trafficTypes } });
});

test("traffic types partition measured bytes and recheck catalog name evidence in both coverage paths", () => {
  const expected = {
    typedBytes: 72_000_000, typedPct: 64, tentativeBytes: 0, tentativePct: 0,
    unknownBytes: 40_500_000, unknownPct: 36,
    byConfidence: { high: 72_000_000, medium: 0, low: 0, unknown: 40_500_000 },
    byType: {
      unknown: { high: 0, medium: 0, low: 0, unknown: 40_500_000 },
      video_streaming: { high: 72_000_000, medium: 0, low: 0, unknown: 0 },
    },
  };
  for (const coverage of [trafficCoverage(boundary), checkTrafficQuality(boundary, now).coverage]) {
    assert.deepEqual(coverage.trafficTypes, expected);
    assert.equal(Object.values(coverage.trafficTypes.byType).flatMap(Object.values).reduce((a, b) => a + b),
      coverage.flowBytes);
    assert.doesNotMatch(JSON.stringify(coverage.trafficTypes), /googlevideo|YouTube|192\.0\.2\.|private-fixture/);
  }
  const data = structuredClone(boundary);
  const duplicate = data.traffic_facts.find(row => row.sample_id === data.traffic_evidence.flow_samples[0].sample_id);
  data.traffic_facts.push({ ...duplicate });
  assert.deepEqual(trafficCoverage(data).trafficTypes, expected);
  data.traffic_facts.at(-1).fact_id += "-conflicting";
  assert.equal(trafficCoverage(data).trafficTypes.typedBytes, 64_000_000);
  data.traffic_facts.pop();
  data.traffic_evidence.flow_samples[0].source = "fake-source";
  assert.equal(trafficCoverage(data).trafficTypes.typedBytes, 64_000_000);
  const malformed = structuredClone(boundary);
  malformed.dns_links.find(link => link.id === duplicate.dns_link_id).evidence_json = "{";
  assert.equal(trafficCoverage(malformed).trafficTypes.typedBytes, 64_000_000);
  const noEvidence = trafficCoverage({ ...boundary, traffic_evidence: undefined });
  assert.equal(noEvidence.trafficTypes.unknownBytes, noEvidence.flowBytes);
  assert.equal(noEvidence.trafficTypes.typedBytes, 0);
  const empty = trafficCoverage({ schema_version: 3, traffic_facts: [] }).trafficTypes;
  assert.deepEqual([empty.typedPct, empty.tentativePct, empty.unknownPct], [null, null, null]);
});

test("traffic types cap linked DNS, host and consensus at medium and suppress conflicts and shared infrastructure", () => {
  const linked = report({ continued: true });
  assert.equal(trafficCoverage(linked).trafficTypes.byType.video_streaming.medium, 72_000_000);
  const data = structuredClone(boundary);
  const sample = data.traffic_evidence.flow_samples[0];
  const row = data.traffic_facts.find(item => item.sample_id === sample.sample_id);
  Object.assign(sample, { stream_key: "ba9e340f9fac0778", connection_start_utc: sample.ts,
    name_source: "flow_host", connection_name: row.dns_qname, name_observed_utc: sample.ts });
  Object.assign(row, { connection_host: row.dns_qname, destination_confidence: "connection_host",
    dns_qname: "", dns_link_id: "", dns_status: "no_match" });
  assert.equal(trafficCoverage(data).trafficTypes.byType.video_streaming.medium, row.bytes);
  row.sni = "example.invalid";
  assert.equal(trafficCoverage(data).trafficTypes.byType.video_streaming.medium, 0);

  const same = report({ shared: ["one.googlevideo.com", "two.googlevideo.com"] });
  assert.equal(checkTrafficQuality(same, now).coverage.trafficTypes.byType.video_streaming.medium, 18_000_000);
  const different = report({ shared: ["openai.com", "anthropic.com"] });
  assert.equal(trafficCoverage(different).trafficTypes.byType.ai_assistant, undefined);
  for (const domain of ["stun.l.google.com", "stun.zoom.us", "example.cloudfront.net",
    "owa.example.invalid", "firebase.example.invalid"]) {
    const coverage = trafficCoverage(report({ bytes: () => [12_500_000], domain }));
    assert.equal(coverage.trafficTypes.unknownBytes, coverage.flowBytes, domain);
  }
  const background = checkTrafficQuality(report({ bytes: () => [12_500_000], domain: "push.apple.com" }), now);
  assert.equal(background.coverage.trafficTypes.byType.service_background.medium, background.coverage.flowBytes);
  assert.equal(background.coverage.applications.attributedBytes, 0);
});

test("selected full-VPS detail uses matching source policy within the same unique flow totals", () => {
  const data = structuredClone(boundary);
  const samples = data.traffic_evidence.flow_samples;
  const rowFor = sample => data.traffic_facts.find(row => row.sample_id === sample.sample_id);
  const selected = { route_source: "ipset", route_basis: "selected_full_vps", matched_ipset: "GR_A_FULL_VPS" };
  const managed = { route_source: "ipset", route_basis: "managed_domain", matched_ipset: "STEALTH_DOMAINS", route: "VPS" };
  for (const i of [1, 5]) {
    samples[i].proto = "udp";
    rowFor(samples[i]).protocol = "udp";
  }
  samples[4].remote_port = "53";
  rowFor(samples[4]).destination_port = "53";
  Object.assign(rowFor(samples[2]), {
    destination_kind: "domain", destination_confidence: "connection_host",
    destination: "video.example", connection_host: "video.example",
  });
  const { selectedFullVps: unavailable, ...baseline } = trafficCoverage(data);
  assert.equal(unavailable, null);
  Object.assign(samples[3], managed);
  Object.assign(rowFor(samples[3]), managed, { unknown_bytes: 0, via_vps_bytes: rowFor(samples[3]).bytes });
  assert.equal(trafficCoverage(data).selectedFullVps, null);
  const dnsPolicy = { route_source: "none", route_basis: "dns_policy", matched_ipset: "" };
  Object.assign(samples[4], dnsPolicy);
  Object.assign(rowFor(samples[4]), dnsPolicy);
  assert.deepEqual(trafficCoverage(data).selectedFullVps, {
    flowBytes: 0, udpBytes: 0, identifiedBytes: 0, unidentifiedUdpBytes: 0, ofAllPct: 0,
  });
  for (const i of [0, 1, 2, 5]) {
    Object.assign(samples[i], selected);
    Object.assign(rowFor(samples[i]), selected);
  }
  const duplicate = rowFor(samples[0]);
  data.traffic_facts.push({ ...duplicate }, { ...duplicate, evidence_level: "connection_event" });
  const { selectedFullVps, ...coverage } = trafficCoverage(data);
  assert.deepEqual(coverage, baseline);
  assert.deepEqual(selectedFullVps, {
    flowBytes: 15_000_000, udpBytes: 4_500_000, identifiedBytes: 12_500_000,
    unidentifiedUdpBytes: 2_500_000, ofAllPct: 13.3,
  });

  for (const change of [
    { route_source: "policy" }, { route_basis: "managed_domain" }, { matched_ipset: "" },
    { client_ip: "192.0.2.99" }, { client_key: "192.0.2.99" }, { proto: "tcp" },
  ]) {
    const conflict = structuredClone(data);
    Object.assign(conflict.traffic_evidence.flow_samples[1], change);
    assert.equal(trafficCoverage(conflict).selectedFullVps, null);
  }
  const missing = structuredClone(data);
  missing.traffic_evidence.flow_samples.pop();
  assert.equal(trafficCoverage(missing).selectedFullVps, null);
  delete missing.traffic_evidence.flow_samples;
  assert.equal(trafficCoverage(missing).selectedFullVps, null);
  const duplicateSample = structuredClone(data);
  duplicateSample.traffic_evidence.flow_samples.push(duplicateSample.traffic_evidence.flow_samples[0]);
  assert.equal(trafficCoverage(duplicateSample).selectedFullVps, null);
  const duplicateObservation = structuredClone(data);
  duplicateObservation.traffic_facts.push({ ...duplicate, fact_id: "duplicate-observation" });
  assert.equal(trafficCoverage(duplicateObservation).selectedFullVps, null);
  const rawOnly = structuredClone(data);
  const claim = rawOnly.traffic_facts.find(row => row.sample_id === samples[1].sample_id);
  Object.assign(claim, managed);
  assert.equal(trafficCoverage(rawOnly).selectedFullVps, null);
});

test("the destination gap rounds up and keeps possible names out of the release decision", () => {
  function unnamedUdp(extraByte) {
    const data = report({ bytes: i => [4_281_000, 1_070_250, 7_148_750 + (i === 8 ? extraByte : 0)] });
    for (const row of data.traffic_facts.filter(r => r.evidence_level === "flow_sample" && !r.dns_qname)) {
      const sample = data.traffic_evidence.flow_samples.find(s => s.sample_id === row.sample_id);
      Object.assign(sample, { proto: "udp", remote_port: "55000" });
      Object.assign(row, { protocol: "udp", destination_port: 55000 });
    }
    return data;
  }
  const exact = checkTrafficQuality(unnamedUdp(0), now);
  assert.equal(exact.status, "pass");
  assert.deepEqual(exact.destinationGap, {
    missingBytes: 0, upperBoundBytes: 48_161_250, needsNewEvidence: false,
  });

  const data = unnamedUdp(1);
  const short = checkTrafficQuality(data, now);
  assert.equal(short.coverage.flowBytes, 112_500_001);
  assert.equal(short.coverage.destinations.identifiedBytes, 48_161_250);
  assert.equal(short.status, "below_minimum");
  assert.deepEqual(short.destinationGap, {
    missingBytes: 1, upperBoundBytes: 48_161_250, needsNewEvidence: true,
  });

  const udp = data.traffic_evidence.flow_samples.find(s => s.proto === "udp");
  // This late answer exists in the report but cannot prove attribution.
  data.traffic_evidence.dns_queries.push({ ...data.traffic_evidence.dns_queries[0],
    id: "late-udp-answer", ts: iso(Date.parse(udp.ts) + 1_000), answer_ip: udp.remote_ip });
  data.collector_metrics.source_row_counts.dns_queries++;
  const possible = checkTrafficQuality(data, now);
  assert.deepEqual(possible.destinationGap, {
    missingBytes: 1, upperBoundBytes: 55_310_000, needsNewEvidence: false,
  });
  assert.equal(possible.coverage.destinations.identifiedBytes, 48_161_250);
  assert.equal(possible.destinationsPass, false);
  assert.equal(possible.status, "below_minimum");
});

test("the UDP evidence grid is disjoint and cross-client answers never credit a cell", () => {
  const data = structuredClone(boundary);
  const evidence = data.traffic_evidence;
  const rows = data.traffic_facts.filter(r => r.evidence_level === "flow_sample" && !r.dns_qname);
  rows.forEach((row, i) => {
    const sample = evidence.flow_samples.find(s => s.sample_id === row.sample_id);
    Object.assign(sample, { proto: "udp", remote_port: "55000" });
    Object.assign(row, { protocol: "udp", destination_port: 55000 });
    if (i < 2) sample.connection_start_utc = sample.ts;
    if (i === 0 || i === 2) {
      evidence.dns_queries.push({ ...evidence.dns_queries[0], id: `grid-${i}`, client_ip: client, answer_ip: row.destination_ip });
    }
    if (i === 1 || i === 3) {
      evidence.dns_queries.push({ ...evidence.dns_queries[0], id: `grid-${i}`, client_ip: "192.0.2.99", answer_ip: row.destination_ip });
    }
  });
  data.collector_metrics.source_row_counts.dns_queries = evidence.dns_queries.length;
  const result = checkTrafficQuality(data, now);
  assert.equal(result.status, "pass");
  const missing = result.coverage.unidentified;
  assert.deepEqual(missing.byTransport, { tcp: 0, udp: 22_500_000, other: 0 });
  assert.deepEqual(missing.udp.byEvidence, {
    startAndAnswer: 2_500_000, startOnly: 2_500_000, answerOnly: 2_500_000, neither: 15_000_000,
  });
  const cells = missing.udp.byEvidence;
  assert.equal(cells.startAndAnswer + cells.startOnly + cells.answerOnly + cells.neither, missing.byTransport.udp);
  assert.equal(cells.answerOnly + cells.neither, missing.udp.withoutStartBytes);
  assert.equal(cells.startOnly + cells.neither, missing.udp.noClientAnswerBytes);
  assert.doesNotMatch(JSON.stringify(result), /192\.0\.2\.|198\.51\.100\.|googlevideo/);
});

test("the UDP evidence grid stays null without complete samples or DNS answers", () => {
  const sample = { sample_id: "s1", connections: 1, connection_start_utc: iso(now - 1000) };
  const fact = { fact_id: "f1", evidence_level: "flow_sample", bytes: 100, event_ts_utc: iso(now),
    sample_id: "s1", protocol: "udp", destination_kind: "ip", destination_ip: "198.51.100.9",
    client_ip: client, dns_status: "no_match" };
  const base = { schema_version: 3, traffic_facts: [fact],
    traffic_evidence: { flow_samples: [sample], dns_queries: [] } };
  assert.deepEqual(trafficCoverage(base).unidentified.udp.byEvidence,
    { startAndAnswer: 0, startOnly: 100, answerOnly: 0, neither: 0 });
  for (const evidence of [{}, { dns_queries: [] }, { flow_samples: [sample] }]) {
    assert.equal(trafficCoverage({ ...base, traffic_evidence: evidence }).unidentified.udp.byEvidence, null);
  }
});

test("v3 accepts exactly 80% named flow bytes and 80% catalog bytes among named flows", () => {
  const result = checkTrafficQuality(boundary, now);
  assert.equal(result.status, "pass");
  assert.equal(result.dnsPass, true);
  assert.equal(result.appsPass, true);
  assert.equal(result.minimumPct, 42.81);
  assert.equal(result.targetPct, 60);
  assert.equal(result.appsMinimumPct, 80);
  assert.equal(result.dnsTargetPct, 80);
  assert.equal(result.destinationsTargetMet, true);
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

test("public Google STUN names keep DNS and connection evidence without supplying app bytes", () => {
  const savedGoogle = classifyAppFamily("accounts.google.com");
  for (const host of ["stun.l.google.com", "STUN2.L.GOOGLE.COM.", "stun42.l.google.com"]) {
    assert.equal(classifyAppFamily(host).app_source, "none");
    assert.equal(isClientAppMatch(host, savedGoogle), false);
  }
  for (const host of ["stunner.l.google.com", "stun-1.l.google.com", "x.stun1.l.google.com", "stun1.google.com"]) {
    assert.equal(classifyAppFamily(host).app_family, "Google");
    assert.equal(isClientAppMatch(host, savedGoogle), true);
  }
  const data = report({ bytes: () => [12_500_000], domain: "stun.l.google.com" });
  const dns = checkTrafficQuality(data, now);
  assert.equal(dns.coverage.dns.namedBytes, 112_500_000);
  assert.equal(dns.coverage.destinations.identifiedBytes, 112_500_000);
  assert.equal(dns.coverage.applications.catalogBytes, 0);
  assert.equal(dns.appsPass, false);

  const sample = data.traffic_evidence.flow_samples[0];
  const row = data.traffic_facts.find(item => item.sample_id === sample.sample_id);
  Object.assign(sample, { stream_key: "ba9e340f9fac0778", connection_start_utc: sample.ts,
    name_source: "flow_host", connection_name: row.dns_qname, name_observed_utc: sample.ts });
  Object.assign(row, { connection_host: row.dns_qname, destination_confidence: "connection_host",
    dns_qname: "", dns_link_id: "", dns_status: "no_match" });
  const host = checkTrafficQuality(data, now);
  assert.equal(host.coverage.dns.namedBytes, 100_000_000);
  assert.equal(host.coverage.destinations.identifiedBytes, 112_500_000);
  assert.equal(host.coverage.destinations.connectionHostBytes, 12_500_000);
  assert.equal(host.coverage.applications.connectionHostBytes, 0);
  assert.equal(host.coverage.applications.attributedBytes, 0);
});

test("the optional start breakdown explains gaps without removing older transfers from the gate", () => {
  const data = report({continued:true, bytes: () => [8_000_000, 2_000_000, 5_000_000]});
  const result = checkTrafficQuality(data, now);
  assert.equal(result.status, "pass");
  assert.equal(result.destinationsPass, true);
  assert.equal(result.destinationsTargetMet, true);
  assert.equal(result.appsPass, true);
  assert.deepEqual(result.warnings, ["dns_below_target"]);
  assert.equal(result.coverage.destinations.identifiedPct, 66.7);
  assert.deepEqual(result.coverage.startEvidence, {
    withStartBytes: 90_000_000, identifiedWithStartBytes: 90_000_000, withStartPct: 100,
    withoutStartBytes: 45_000_000, identifiedWithoutStartBytes: 0, withoutStartPct: 0,
  });
  const unanchored = checkTrafficQuality(boundary, now).coverage.startEvidence;
  assert.equal(unanchored.withStartPct, null);
  assert.equal(unanchored.withoutStartPct, 80);
});

test("75% app coverage no longer meets the 80% objective even with destinations above target", () => {
  const minimum = checkTrafficQuality(report({bytes: () => belowTarget}), now);
  assert.equal(minimum.status, "below_minimum");
  assert.equal(minimum.minimumPct, 42.81);
  assert.equal(minimum.targetPct, 60);
  assert.equal(minimum.destinationsPass, true);
  assert.equal(minimum.destinationsTargetMet, true);
  assert.equal(minimum.appsPass, false);
  assert.equal(minimum.coverage.dns.namedPct, 75);
  assert.equal(minimum.coverage.applications.ofNamedPct, 75);
  assert.deepEqual(minimum.warnings, ["dns_below_target"]);
  const close = checkTrafficQuality(report({ bytes: i => i === 8 ? [7_999_999, 2_000_001, 2_500_000] : atTarget }), now);
  assert.equal(close.status, "below_minimum");
  assert.equal(close.appsPass, false);
});

test("the release gate keeps verified DNS bytes when the catalog declines an app", () => {
  const known = checkTrafficQuality(report({ domain: "school.mos.ru" }), now);
  assert.equal(known.status, "pass");
  assert.equal(known.coverage.applications.identifiedCatalogBytes, 9 * atTarget[0]);
  for (const domain of ["other.school.mos.ru", "youtube.storage.googleapis.com", "cdn.cloudfront.net"]) {
    const unknown = checkTrafficQuality(report({ domain }), now);
    assert.equal(unknown.status, "below_minimum", domain);
    assert.equal(unknown.appsPass, false);
    assert.equal(unknown.destinationsPass, true);
    assert.deepEqual(unknown.coverage.destinations, known.coverage.destinations);
    assert.deepEqual(unknown.coverage.dns, known.coverage.dns);
    assert.equal(unknown.coverage.flowBytes, known.coverage.flowBytes);
    assert.equal(unknown.coverage.applications.identifiedCatalogBytes, 0);
  }
});

test("one byte below the DNS target only warns, while one byte below the app minimum fails", () => {
  const dns = checkTrafficQuality(report({ bytes: i => i === 8 ? [8_000_000, 1_999_999, 2_500_001] : atTarget }), now);
  assert.equal(dns.coverage.dns.namedPct, 80);
  assert.equal(dns.status, "pass");
  assert.equal(dns.dnsPass, false);
  assert.equal(dns.appsPass, true);
  assert.equal(dns.destinationsTargetMet, true);
  assert.deepEqual(dns.warnings, ["dns_below_target"]);
  const apps = checkTrafficQuality(report({ bytes: i => i === 8 ? [7_999_999, 2_000_001, 2_500_000] : atTarget }), now);
  assert.equal(apps.coverage.applications.ofNamedPct, 80);
  assert.equal(apps.status, "below_minimum");
  assert.equal(apps.dnsPass, true);
  assert.equal(apps.appsPass, false);
  assert.deepEqual(apps.warnings, []);
});

test("destinations accept the inclusive 42.81% minimum and warn below the inclusive 60% stretch", () => {
  const atMinimum = [4_281_000, 1_070_250, 7_148_750];
  const atStretch = [6_000_000, 1_500_000, 5_000_000];
  const minimum = checkTrafficQuality(report({ bytes: () => atMinimum }), now);
  assert.equal(minimum.status, "pass");
  assert.equal(minimum.destinationsPass, true);
  assert.equal(minimum.destinationsTargetMet, false);
  assert.equal(minimum.appsPass, true);
  assert.equal(minimum.coverage.destinations.identifiedPct, 42.8);
  assert.equal(minimum.destinationGap.missingBytes, 0);
  assert.deepEqual(minimum.warnings, ["dns_below_target", "destinations_below_target"]);
  // One byte short fails even though both coverage values round to 42.8%.
  const under = checkTrafficQuality(report({ bytes: i => i === 8 ? [4_281_000, 1_070_249, 7_148_751] : atMinimum }), now);
  assert.equal(under.status, "below_minimum");
  assert.equal(under.destinationsPass, false);
  assert.equal(under.appsPass, true);
  assert.equal(under.coverage.destinations.identifiedPct, 42.8);
  assert.equal(under.destinationGap.missingBytes, 1);
  assert.deepEqual(under.warnings, []);
  const stretch = checkTrafficQuality(report({ bytes: () => atStretch }), now);
  assert.equal(stretch.status, "pass");
  assert.equal(stretch.destinationsTargetMet, true);
  assert.equal(stretch.coverage.destinations.identifiedPct, 60);
  assert.deepEqual(stretch.warnings, ["dns_below_target"]);
  // One byte short of 60% still releases at the minimum, with both warnings.
  const shy = checkTrafficQuality(report({ bytes: i => i === 8 ? [6_000_000, 1_499_999, 5_000_001] : atStretch }), now);
  assert.equal(shy.status, "pass");
  assert.equal(shy.destinationsPass, true);
  assert.equal(shy.destinationsTargetMet, false);
  assert.equal(shy.appsPass, true);
  assert.equal(shy.coverage.destinations.identifiedPct, 60);
  assert.deepEqual(shy.warnings, ["dns_below_target", "destinations_below_target"]);
});

test("shared answers contribute to flow volume but never increase named bytes", () => {
  const result = checkTrafficQuality(report({ shared: ["unclassified.invalid", "other.invalid"] }), now);
  assert.equal(result.status, "pass");
  assert.equal(result.dnsPass, false);
  assert.equal(result.destinationsPass, true);
  assert.equal(result.destinationsTargetMet, true);
  assert.equal(result.coverage.dns.namedPct, 64);
  assert.ok(result.coverage.dns.sharedBytes > 0);
  assert.equal(result.coverage.applications.ofNamedPct, 100);
  assert.deepEqual(result.warnings, ["dns_below_target"]);
});

test("the destination minimum and gap remain exact near MAX_SAFE_INTEGER", () => {
  for (const delta of [-1, 0, 1]) {
    const data = report({ bytes: i => {
      const named = 428_100_000_000_000 + (i === 8 ? delta : 0);
      return [named - 1_000, 1_000, 1_000_000_000_000_000 - named];
    } });
    const result = checkTrafficQuality(data, now);
    assert.equal(result.coverage.flowBytes, 9_000_000_000_000_000);
    assert.equal(result.status, delta < 0 ? "below_minimum" : "pass");
    assert.equal(result.destinationGap.missingBytes, delta < 0 ? 1 : 0);
  }
});

test("a background candidate vetoes app-only consensus without changing either name ratio", () => {
  for (const [shared, expected] of [
    [["video.googlevideo.com", "www.youtube.com"], 18_000_000],
    [["ads.youtube.com", "www.youtube.com"], 0],
    [["www.apple.com", "push.apple.com"], 0],
    [["stun2.l.google.com", "accounts.google.com"], 0],
    [["stun-1.l.google.com", "accounts.google.com"], 18_000_000],
  ]) {
    const result = checkTrafficQuality(report({ shared }), now);
    assert.equal(result.coverage.flowBytes, 112_500_000);
    assert.equal(result.coverage.dns.sharedBytes, 18_000_000);
    assert.equal(result.coverage.destinations.identifiedBytes, 72_000_000);
    assert.equal(result.coverage.applications.consensusBytes, expected);
    assert.equal(result.coverage.applications.attributedBytes, 72_000_000 + expected);
    assert.equal(result.status, "pass");
    assert.deepEqual(result.warnings, ["dns_below_target"]);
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

test("a fresh snapshot cannot extend the ten-minute lifetime of its last observation", () => {
  const cutoff = now - 60_000 + 600_000; // The last poll precedes generation by one minute.
  const atCutoff = checkTrafficQuality(boundary, cutoff);
  const pastCutoff = checkTrafficQuality(boundary, cutoff + 1);
  assert.equal(atCutoff.status, "pass");
  assert.deepEqual(atCutoff.reasons, []);
  assert.equal(pastCutoff.status, "insufficient");
  assert.deepEqual(pastCutoff.reasons, ["stale_or_future"]);
  for (const result of [atCutoff, pastCutoff]) {
    assert.equal(result.destinationsPass, true);
    assert.equal(result.appsPass, true);
  }
  assert.deepEqual(pastCutoff.coverage, atCutoff.coverage);
  assert.deepEqual(pastCutoff.blockBytes, atCutoff.blockBytes);
  assert.equal(pastCutoff.polls, atCutoff.polls);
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

test("a passing nine-poll window can hide low application coverage over the full hour", () => {
  const data = report({
    polls: 13,
    bytes: poll => poll >= 1 && poll <= 3 ? [4_000_000, 16_000_000, 5_000_000] : atTarget,
  });
  const current = checkTrafficQuality(data, now);
  assert.equal(current.status, "pass");
  assert.equal(current.polls, 9);
  assert.equal(current.coverage.flowBytes, 112_500_000);
  assert.equal(current.coverage.applications.ofNamedPct, 80);

  // Exclude the opening poll. The first three increments each carry twice the usual volume.
  const end = now - 60_000;
  const hour = observedInterval(data, end - 3_600_000, end);
  assert.equal("status" in hour, false);
  assert.equal(hour.polls, 12);
  assert.equal(hour.up, 360);
  assert.equal(hour.down, 187_499_640);
  assert.equal(hour.coverage.flowBytes, 187_500_000);
  assert.equal(hour.coverage.destinations.identifiedBytes, 150_000_000);
  assert.equal(hour.coverage.applications.identifiedCatalogBytes, 84_000_000);
  assert.equal(hour.coverage.applications.ofNamedPct, 56);
  assert.ok(hour.coverage.applications.ofNamedPct < current.appsMinimumPct);
});

test("the passive hour CLI summarizes one fixed interval without promotion or identifiers", () => {
  const command = fileURLToPath(new URL("../modules/traffic-intelligence/bin/traffic-coverage.mjs", import.meta.url));
  const data = report({ polls: 13 });
  const start = now - 60_000 - 12 * 300_000;
  const hour = iso(start);
  const folder = mkdtempSync(join(tmpdir(), "coverage-hour-"));
  const input = join(folder, "input"), cidrs = join(folder, "cidrs");
  writeFileSync(cidrs, "203.0.113.0/24\n");
  function run(args, value = data) {
    writeFileSync(input, typeof value === "string" ? value : JSON.stringify(value));
    const fd = openSync(input, "r");
    try {
      return spawnSync(process.execPath, [command, ...args],
        { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 10_000 });
    } finally {
      closeSync(fd);
    }
  }
  function rejected(args, value) {
    const result = run(args, value);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.doesNotMatch(result.stdout + result.stderr, /192\.0\.2\.|198\.51\.100\.|googlevideo|private-fixture/);
  }
  function capped(poll, count) {
    const clone = structuredClone(data);
    const original = clone.traffic_evidence.flow_samples[poll * 3];
    const fact = clone.traffic_facts.find(row => row.sample_id === original.sample_id);
    for (let n = 3; n < count; n++) {
      const sample_id = hash("hour-cap", poll, n);
      clone.traffic_evidence.flow_samples.push({ ...original, sample_id });
      clone.traffic_facts.push({ ...fact, sample_id, fact_id: hash("hour-fact", poll, n) });
    }
    const counts = clone.collector_metrics.source_row_counts;
    counts.traffic_facts = clone.traffic_facts.length;
    counts.flow_samples = clone.traffic_evidence.flow_samples.length;
    return clone;
  }
  function shifted(ms) {
    const clone = structuredClone(data);
    const from = iso(start + 6 * 300_000), to = iso(start + 6 * 300_000 + ms);
    for (const s of clone.traffic_evidence.flow_samples) if (s.ts === from) s.ts = to;
    for (const f of clone.traffic_facts) if (f.event_ts_utc === from) f.event_ts_utc = to;
    return clone;
  }
  try {
    const result = run(["--hour", hour]);
    assert.equal(result.status, 0);
    const out = JSON.parse(result.stdout);
    assert.equal(out.diagnosticOnly, true);
    assert.equal(out.startUtc, hour);
    assert.equal(out.endUtc, iso(start + 3_600_000));
    assert.equal(out.durationSeconds, 3600);
    // The first poll is only an anchor: 13 edges yield 12 polls of bytes.
    assert.equal(out.polls, 12);
    assert.equal(out.up, 360);
    assert.equal(out.down, 149_999_640);
    assert.equal(out.coverage.flowBytes, 150_000_000);
    assert.equal(out.coverage.trafficTypes.byType.video_streaming.high, 96_000_000);
    assert.equal(out.coverage.trafficTypes.unknownBytes, 54_000_000);
    assert.equal(out.coverage.firstSampleUtc, iso(start + 300_000));
    assert.equal(out.status, undefined);
    assert.doesNotMatch(result.stdout, /192\.0\.2\.|198\.51\.100\.|googlevideo|pass/i);
    const zoned = new Date(start + 10_800_000).toISOString().replace("Z", "+03:00");
    assert.deepEqual(JSON.parse(run(["--hour", zoned]).stdout), out);
    assert.deepEqual(JSON.parse(run(["--hour", hour.replace(".000Z", "Z")]).stdout), out);
    // Jitter preserves measured bytes but can change the DNS evidence at a boundary.
    const jittered = JSON.parse(run(["--hour", hour], shifted(29_000)).stdout);
    assert.equal(jittered.coverage.flowBytes, out.coverage.flowBytes);
    assert.equal(jittered.polls, 12);
    for (const bad of ["not-a-time", "2026-03-16T07:41Z", hour.replace("Z", ""),
      "2026-02-30T07:41:00Z"]) {
      rejected(["--hour", bad]);
    }
    rejected(["--hour", hour, "--hour", hour]);
    rejected(["--hour", iso(start + 150_000)]);
    rejected(["--hour", hour], shifted(31_000));
    rejected(["--hour", hour], shifted(150_000));
    rejected(["--hour", hour], report({ polls: 13, omit: [6] }));
    rejected(["--hour", hour], report({ polls: 13, omit: [0] }));
    for (const poll of [0, 6]) for (const n of [1200, 2400]) rejected(["--hour", hour], capped(poll, n));
    for (const mutate of [
      d => { d.traffic_facts.find(f => f.sample_id === d.traffic_evidence.flow_samples[0].sample_id).sample_id = "other"; },
      d => { d.traffic_evidence.flow_samples[0].sample_id = d.traffic_evidence.flow_samples[3].sample_id; },
      d => { d.traffic_evidence.flow_samples[0].sample_id = d.traffic_evidence.flow_samples[1].sample_id; },
      d => { d.traffic_evidence.flow_samples[0].sample_id = ""; },
      d => { d.traffic_evidence.flow_samples[6].sample_id = ""; },
    ]) {
      const clone = structuredClone(data);
      mutate(clone);
      rejected(["--hour", hour], clone);
    }
    rejected(["--hour", hour, "--check"]);
    rejected(["--hour", hour, "--since", iso(now)]);
    rejected(["--hour", hour, "--zoom-meetings-cidrs", cidrs]);
    rejected(["--hour", hour], "private-fixture-invalid-json");
    const { traffic_evidence, ...noEvidence } = data;
    rejected(["--hour", hour], noEvidence);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the lab hour diagnostic pairs an empty baseline receipt with twelve sampled edges", () => {
  const full = report({ polls: 13 });
  // Cold start: the baseline snapshot keeps its timestamp but has no rows.
  const data = report({ polls: 13, omit: [0] });
  const start = now - 60_000 - 12 * 300_000;
  const edges = Array.from({ length: 13 }, (_, i) => ({
    time: start + i * 300_000, facts: i ? 3 : 0,
    reason: i ? "sampled" : "baseline_initialized",
  }));
  const edit = (i, change) => edges.map((edge, j) => j === i ? { ...edge, ...change } : edge);
  const rejects = (value, list) => assert.throws(() => observedLabHour(value, list),
    err => err instanceof Error && err.message === "");
  const result = observedLabHour(data, edges);
  assert.deepEqual(Object.keys(result).sort(), ["coverage", "diagnosticOnly", "down", "polls", "up"]);
  assert.equal(result.diagnosticOnly, true);
  assert.equal(result.polls, 12);
  assert.equal(result.up, 360);
  assert.equal(result.down, 149_999_640);
  assert.equal(result.coverage.flowBytes, 150_000_000);
  assert.equal(result.coverage.trafficTypes.byType.video_streaming.high, 96_000_000);
  assert.equal(result.coverage.trafficTypes.unknownBytes, 54_000_000);
  assert.equal(result.coverage.dns.namedPct, 80);
  assert.equal(result.coverage.destinations.identifiedPct, 80);
  assert.doesNotMatch(JSON.stringify(result), /192\.0\.2\.|198\.51\.100\.|googlevideo/);
  // The first delta is kept: same bytes as the regular interval over the full report.
  const interval = observedInterval(full, start, start + 3_600_000);
  assert.deepEqual([result.polls, result.up, result.down], [interval.polls, interval.up, interval.down]);
  assert.equal(result.coverage.flowBytes, interval.coverage.flowBytes);
  assert.equal(result.coverage.dns.namedBytes, interval.coverage.dns.namedBytes);
  assert.equal(result.coverage.destinations.identifiedBytes, interval.coverage.destinations.identifiedBytes);
  assert.equal(result.coverage.applications.attributedBytes, interval.coverage.applications.attributedBytes);
  // Missing, skipped, repeated and extra edges never form a complete hour.
  rejects(data, null);
  rejects(data, edges.slice(0, 12));
  rejects(data, edges.filter((_, i) => i !== 6));
  rejects(data, [...edges, edges[12]]);
  rejects(data, edit(6, { time: edges[5].time }));
  rejects(data, edit(6, { time: edges[6].time + 300_000 }));
  rejects(data, edges.map((edge, i) => i === 4 ? null : edge));
  rejects(data, edit(4, { time: edges[4].time + 0.5 }));
  rejects(data, edit(4, { facts: "3" }));
  rejects(data, edit(0, { facts: 3 }));
  rejects(data, edit(0, { reason: "sampled" }));
  rejects(data, edit(4, { reason: "baseline_initialized" }));
  // The actual receipt must match its rows even with sub-second drift.
  rejects(data, edit(6, { time: edges[6].time + 1 }));
  rejects(data, edges.map((e, i) => ({...e, time: e.time + i * 5_000})));
  rejects(data, edit(6, { time: edges[6].time + 31_000 }));
  rejects(data, edit(0, { time: edges[0].time + 31_000 }));
  function shifted(ms) {
    const clone = structuredClone(data);
    const from = iso(start + 6 * 300_000), to = iso(start + 6 * 300_000 + ms);
    for (const s of clone.traffic_evidence.flow_samples) if (s.ts === from) s.ts = to;
    for (const f of clone.traffic_facts) if (f.event_ts_utc === from) f.event_ts_utc = to;
    return clone;
  }
  const jittered = observedLabHour(shifted(29_000), edit(6, { time: edges[6].time + 29_000 }));
  assert.deepEqual([jittered.polls, jittered.up, jittered.coverage.flowBytes], [12, 360, 150_000_000]);
  rejects(shifted(31_000), edit(6, { time: edges[6].time + 31_000 }));
  rejects(report({ polls: 13, omit: [0, 6] }), edges);
  // Receipt facts must equal the rows measured at that timestamp, under the cap.
  rejects(data, edit(3, { facts: 4 }));
  rejects(data, edit(3, { facts: 0 }));
  function capped(poll, count) {
    const clone = structuredClone(data);
    const original = clone.traffic_evidence.flow_samples[poll * 3];
    const fact = clone.traffic_facts.find(row => row.sample_id === original.sample_id);
    for (let n = 3; n < count; n++) {
      const sample_id = hash("lab-cap", poll, n);
      clone.traffic_evidence.flow_samples.push({ ...original, sample_id });
      clone.traffic_facts.push({ ...fact, sample_id, fact_id: hash("lab-fact", poll, n) });
    }
    const counts = clone.collector_metrics.source_row_counts;
    counts.traffic_facts = clone.traffic_facts.length;
    counts.flow_samples = clone.traffic_evidence.flow_samples.length;
    return clone;
  }
  for (const n of [1200, 2400]) {
    rejects(data, edit(3, { facts: n }));
    rejects(capped(2, n), edit(3, { facts: n }));
  }
  rejects(capped(2, 1200), edges);
  assert.equal(observedLabHour(capped(2, 2399), edit(3, { facts: 2399 })).up, 360 + 2396 * 10);
  // Tampered arithmetic or replayed identifiers fail closed without leakage.
  for (const corrupt of [
    d => { d.traffic_facts[0].unknown_bytes++; },
    d => { d.traffic_evidence.flow_samples[0].total_bytes++; },
    d => { d.collector_metrics.source_row_counts.traffic_facts++; },
    d => { d.traffic_facts[1].fact_id = d.traffic_facts[0].fact_id; },
    d => { d.traffic_evidence.flow_samples[0].sample_id = d.traffic_evidence.flow_samples[1].sample_id; },
    d => { d.traffic_facts[0].sample_id = "missing"; },
  ]) {
    const clone = structuredClone(data);
    corrupt(clone);
    rejects(clone, edges);
  }
  // A real baseline with rows is not a cold start, and release paths are untouched.
  rejects(full, edges);
  rejects(boundary, edges);
  rejects(null, edges);
  assert.equal(checkTrafficQuality(boundary, now).status, "pass");
  assert.equal(checkTrafficQuality(data, now).status, "pass");
  assert.equal(checkTrafficQuality(full, now).status, "pass");
  assert.deepEqual([interval.polls, interval.up, interval.down], [12, 360, 149_999_640]);
  assert.throws(() => observedInterval(data, start, start + 3_600_000),
    err => err instanceof Error && err.message === "");
});

test("the lab hour CLI replays an actual supervisor journal without promotion or identifiers", () => {
  const command = fileURLToPath(new URL("../modules/traffic-intelligence/bin/traffic-coverage.mjs", import.meta.url));
  const data = report({ polls: 13, omit: [0] });
  const first = (now - 60_000 - 12 * 300_000) / 1000;
  const meter = { min_mem: 512.5, max_load: 0.4, max_rss: 21.25 };
  const slots = Array.from({ length: 13 }, (_, i) => ({
    kind: "slot", at: first + i * 300, slot: i, boundary: first + i * 300,
    snapshot: { time: (first + i * 300) * 1000, reason: i ? "sampled" : "baseline_initialized", facts: i ? 3 : 0 },
    ...(i && { flows: 40, kernel_drops: 0, wire_reason: "ok", seconds: 292, published: 2, discarded_leases: 0 }),
    ...meter,
  }));
  const rows = [{ kind: "ready", at: first - 60, slots: 13, interval: 300, first }, ...slots,
    { kind: "end", at: first + 3_600, status: "complete", reason: "complete", ...meter }];
  const folder = mkdtempSync(join(tmpdir(), "coverage-lab-hour-"));
  const input = join(folder, "input"), journal = join(folder, "hour.jsonl");
  function run(list = rows, args = ["--lab-hour", journal], value = data) {
    writeFileSync(journal, list.map(row => JSON.stringify(row)).join("\n") + "\n");
    writeFileSync(input, typeof value === "string" ? value : JSON.stringify(value));
    const fd = openSync(input, "r");
    try {
      return spawnSync(process.execPath, [command, ...args],
        { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 10_000 });
    } finally {
      closeSync(fd);
    }
  }
  function rejected(list, args, value) {
    const result = run(list, args, value);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr,
      /192\.0\.2\.|198\.51\.100\.|googlevideo|private-fixture|hour\.jsonl|coverage-lab-hour/);
  }
  const edit = (i, change) => rows.map(row => row.slot === i ? { ...row, ...change } : row);
  try {
    const result = run();
    assert.equal(result.status, 0);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(out).sort(), ["coverage", "diagnosticOnly", "down", "durationSeconds",
      "endUtc", "listeningSeconds", "polls", "startUtc", "tlsCompleteSlots", "up"]);
    assert.equal(out.diagnosticOnly, true);
    assert.equal(out.startUtc, iso(first * 1000));
    assert.equal(out.endUtc, iso(first * 1000 + 3_600_000));
    assert.equal(out.durationSeconds, 3_600);
    assert.equal(out.polls, 12);
    assert.equal(out.up, 360);
    assert.equal(out.down, 149_999_640);
    assert.equal(out.coverage.flowBytes, 150_000_000);
    assert.equal(out.listeningSeconds, 12 * 292);
    assert.equal(out.tlsCompleteSlots, 12);
    const shifted = JSON.parse(run(edit(0, { snapshot: { ...slots[0].snapshot, time: first * 1000 + 1_000 } })).stdout);
    assert.equal(shifted.startUtc, iso(first * 1000 + 1_000));
    assert.equal(shifted.durationSeconds, 3_599);
    assert.doesNotMatch(result.stdout, /192\.0\.2\.|198\.51\.100\.|googlevideo|pass|hour\.jsonl|coverage-lab-hour/i);
    // Pressure or kernel drops lower the TLS-complete count, never the measured bytes.
    for (const change of [{ wire_reason: "pressure" }, { kernel_drops: 1 }]) {
      const shed = JSON.parse(run(edit(3, change)).stdout);
      assert.equal(shed.tlsCompleteSlots, 11);
      assert.deepEqual([shed.polls, shed.up, shed.down, shed.listeningSeconds], [12, 360, 149_999_640, 3_504]);
    }
    rejected(rows.map(row => row.kind === "end" ? { ...row, status: "stopped", reason: "memory_low" } : row));
    rejected(rows, ["--lab-hour", journal, "--lab-hour", journal]);
    rejected(rows, ["--lab-hour", journal, "--check"]);
    rejected(rows, ["--lab-hour", join(folder, "missing.jsonl")]);
    rejected(rows, ["--lab-hour", folder]);
    rejected(rows.filter(row => row.slot !== 6));
    rejected(edit(6, { slot: 7 }));
    rejected(edit(3, { snapshot: { ...slots[3].snapshot, facts: 4 } }));
    rejected(edit(3, { snapshot: { ...slots[3].snapshot, time: slots[3].snapshot.time + 6_000 } }));
    rejected(edit(3, { boundary: first + 3 * 300 + 1 }));
    rejected(edit(3, { seconds: 299 }));
    rejected(edit(3, { seconds: 258 }));
    const tampered = structuredClone(data);
    tampered.traffic_evidence.flow_samples[0].total_bytes++;
    rejected(rows, undefined, tampered);
    rejected(rows, undefined, "private-fixture-invalid-json");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
