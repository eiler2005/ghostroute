import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchTrafficOnce } from "../bin/traffic-watch.mjs";
import { opportunitiesReport, sensitivity, updateOpportunities } from "../lib/opportunities.mjs";
import { releaseVersions } from "../lib/release-quality/versions.mjs";
import { emptyBytes } from "../lib/release-quality/criteria.mjs";

const now = Date.now(), period = 300_000;
const iso = n => new Date(n).toISOString();
const revision = "a".repeat(40);
process.env.TRAFFIC_ANALYZER_REVISION = revision;
const host = "archive.example.invalid";

function fixture(at = now, count = 9) {
  const versions = releaseVersions("cafe777");
  const window = { period: "today", timezone: "UTC", start_ts_utc: iso(at - 43_200_000), end_ts_utc: iso(at + 43_200_000) };
  const generated_at = iso(at);
  const raw = { schema_version: 1, window, generated_at, flow_samples: [], dns_queries: [],
    flow_poll_counts: [], collector_metrics: { revision: versions.collector } };
  const counts = { flow_samples: count, traffic_facts: count, dns_links: 0, dns_queries: 0 };
  const facts = { schema_version: 3, generated_at, window, traffic_evidence: raw, traffic_facts: [], dns_links: [],
    source: { source_report: "traffic-evidence", period: "today" }, collector_metrics: { source_row_counts: counts } };
  const ledger = { qualitySchemaVersion: 1, generatedAt: generated_at, since: 0, versions, recent: [] };
  for (let i = 0; i < count; i++) {
    const time = at - 5_000 - (count - i - 1) * period, ts = iso(time);
    const client_ip = "192.0.2.10", ip = "198.51.100.10", id = "sample-" + ts;
    const source = "conntrack_event_delta", bytes = 100;
    raw.flow_samples.push({ sample_id: id, ts, total_bytes: bytes, out_bytes: 0, in_bytes: bytes,
      status: "ok", source, allocation_basis: "observed_delta", client_ip, remote_ip: ip, proto: "tcp",
      remote_port: 443, connections: 1, connection_start_utc: iso(time - 10_000), stream_key: "cafe7a66eafb093d" });
    facts.traffic_facts.push({ fact_id: id, sample_id: id, traffic_class: "client", event_ts_utc: ts,
      evidence_level: "flow_sample", accounting_status: "ok", sources: ["traffic-evidence", source],
      allocation_basis: "observed_delta", byte_confidence: "observed", client_key: client_ip, client_ip,
      destination_ip: ip, destination_port: 443, protocol: "tcp", connections: 1, destination_kind: "ip", destination: ip,
      bytes, bytes_up: 0, bytes_down: bytes, via_vps_bytes: 0, direct_bytes: bytes, unknown_bytes: 0,
      route: "Direct", dns_status: "no_match" });
    raw.flow_poll_counts.push({ ts, facts: 1 });
    ledger.recent.push({ ...emptyBytes(), time, versions, verified: true, facts: 1,
      flowBytes: bytes, downloadBytes: bytes, tcpBytes: bytes });
  }
  function name(i, value = host, bucket = "gapBytes") {
    const r = facts.traffic_facts[i], s = raw.flow_samples[i], p = ledger.recent[i];
    Object.assign(s, { name_source: "flow_host", connection_name: value, name_observed_utc: s.connection_start_utc });
    Object.assign(r, { destination_kind: "domain", destination: value, connection_host: value,
      destination_confidence: "connection_host" });
    p.namedBytes = p[bucket] = r.bytes;
  }
  function udp(i) {
    const policy = { route_source: "ipset", route_basis: "selected_full_vps", matched_ipset: "GR_A_FULL_VPS" };
    Object.assign(raw.flow_samples[i], policy, { proto: "udp" });
    Object.assign(facts.traffic_facts[i], policy, { protocol: "udp", route: "VPS", via_vps_bytes: 100, direct_bytes: 0 });
    Object.assign(ledger.recent[i], { udpBytes: 100, tcpBytes: 0 });
  }
  function answer(i, age, domain, extra) {
    const s = raw.flow_samples[i];
    raw.dns_queries.push({ id: String(++counts.dns_queries), status: "ok", event_type: "answer", qtype: "A",
      domain, client_ip: s.client_ip, answer_ip: s.remote_ip, ts_source: "source_timestamp",
      ts: iso(Date.parse(s.connection_start_utc) - age), ...extra });
  }
  return { facts, ledger, raw, name, udp, answer, update: previous => updateOpportunities(facts, ledger, previous, at) };
}

function capped(index) {
  const f = fixture(now, 2);
  const poll = f.ledger.recent[index];
  f.name(index, "clipped.example.invalid");
  const sample = f.raw.flow_samples[index], row = f.facts.traffic_facts[index];
  // Prove the real count, not just a forged receipt with a large number.
  for (let n = 1; n < 2400; n++) {
    const id = "part-" + n;
    f.raw.flow_samples.push({ ...sample, sample_id: id });
    f.facts.traffic_facts.push({ ...row, sample_id: id, fact_id: id });
  }
  f.facts.traffic_facts.sort((a,b) => a.event_ts_utc.localeCompare(b.event_ts_utc));
  Object.assign(f.facts.collector_metrics.source_row_counts, { flow_samples: 2401, traffic_facts: 2401 });
  f.raw.flow_poll_counts.splice(index, 1);
  f.ledger.recent.splice(index, 1);
  f.ledger.clipped = [{ time: poll.time, flowBytes: 240000, namedBytes: 240000, appBytes: 0,
    droppedGroups: 5, droppedBytes: 900 }];
  if (index) f.raw.flow_volume_receipt = { ts: sample.ts, facts: 2400, retainedBytes: 240000,
    droppedGroups: 5, droppedBytes: 900 };
  return f;
}

test("clipped latest poll pauses opportunities, a complete successor resumes immediately", () => {
  const f = capped(1);
  assert.equal(f.update(), null);
  const next = capped(0);
  next.raw.flow_poll_counts.unshift({ ts: iso(now - 3 * period), facts: 42 });
  const result = next.update();
  assert.equal(result.polls.length, 1);
  assert.equal(result.polls[0].flowBytes, 100);
  assert.equal(JSON.stringify(result).includes("clipped.example.invalid"), false);
});

test("the snapshot worker publishes the observed total and the diagnostic CLI defers without a new report", t => {
  const dir = mkdtempSync(join(tmpdir(), "limited-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [out, input, history] = ["out", "in", "ledger"].map(name => join(dir, name));
  for (const path of [out, input, history]) mkdirSync(path, { mode: 0o700 });
  const { traffic_evidence, ...facts } = capped(1).facts;
  const stamp = facts.generated_at.replace(/[:.]/g, "-");
  for (const [name, value] of Object.entries({ facts, evidence: traffic_evidence })) {
    writeFileSync(join(input, "traffic_" + name + "-" + stamp + ".json"), JSON.stringify(value), { mode: 0o600 });
  }
  watchTrafficOnce(input, history, { now });
  const model = JSON.parse(readFileSync(join(history, "release-quality.json")));
  assert.equal(model.volume.totalBytes, 241000);
  assert.equal(model.volume.droppedBytes, 900);
  assert.equal(model.periods[0].flowBytes, 100);
  assert.notEqual(model.quality.overall, "pass");
  const cli = fileURLToPath(new URL("../bin/traffic-opportunities.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "collect", out, input, history], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /deferred/);
  assert.equal(statSync(join(out, "opportunities.json"), { throwIfNoEntry: false }), undefined);
});

test("inconsistent cap receipt, history or latest sample cannot suppress a real diagnostic error", () => {
  for (const corrupt of [
    f => { f.raw.flow_volume_receipt.retainedBytes++; }, f => { f.ledger.clipped[0].droppedBytes++; },
    f => { f.raw.flow_poll_counts.push({ ts: f.raw.flow_volume_receipt.ts, facts: 2400 }); },
    f => { delete f.raw.flow_volume_receipt; }, f => { f.raw.flow_samples[1].total_bytes++; },
  ]) {
    const f = capped(1);
    corrupt(f);
    assert.throws(() => f.update());
  }
});

// Same single-stream identity across adjacent polls; caller decides which rows are named.
function pair(count = 2) {
  const f = fixture(now, count);
  const birth = f.raw.flow_samples[0].connection_start_utc;
  for (const s of f.raw.flow_samples) s.connection_start_utc = birth;
  return f;
}

const zeroEvidence = () => ({ tcpCarriedBytes: 0, fullUdpNoPeerBytes: 0, fullUdpOnePeerBytes: 0,
  fullUdpConflictBytes: 0, fullUdpOutsideBytes: 0, fullUdpDnsBytes: 0, fullUdpHostBytes: 0 });

test("tcp replay flags a clean unnamed successor once and never touches real counts", () => {
  const f = pair();
  f.name(0);
  const state = f.update(), [first, second] = state.polls;
  assert.deepEqual(first.evidence, zeroEvidence());
  assert.equal(second.evidence.tcpCarriedBytes, 100);
  assert.equal(second.signals.earlierStreamBytes, 100);
  assert.equal(second.namedBytes, 0);
  assert.equal(second.gapBytes, 0);
  assert.equal(second.reasons.noNameAtStart, 100);
  const report = opportunitiesReport(state);
  assert.equal(report.totals.flowBytes, 200);
  assert.equal(report.totals.namedBytes, 100);
  assert.equal(report.totals.appBytes, 0);
  assert.deepEqual(f.update(state), state);
  const legacy = structuredClone(state);
  for (const p of legacy.polls) delete p.evidence;
  const old = opportunitiesReport(legacy);
  assert.deepEqual(report.totals, old.totals);
  assert.deepEqual(report.observed, old.observed);
  const bare = pair();
  assert.equal(bare.update().polls[1].evidence.tcpCarriedBytes, 0);
});

test("tcp carry refuses hinted, named, re-identified, or non-TCP successors", () => {
  for (const [label, change] of [
    ["sni", f => { f.facts.traffic_facts[1].sni = "video.example.invalid"; }],
    ["candidates", f => { f.facts.traffic_facts[1].dns_candidate_domains = ["other.example.invalid"]; }],
    ["unverified host", f => { f.raw.flow_samples[1].connection_name = host; }],
    ["different channel", f => { f.facts.traffic_facts[1].channel = "other"; }],
    ["different client", f => { f.facts.traffic_facts[1].client_key = f.raw.flow_samples[1].client_key = "another"; }],
    ["conflicting answer", f => f.answer(1, 2000, "another.example.invalid")],
    ["dns qname", f => { f.facts.traffic_facts[1].dns_qname = host; }],
    ["shared status", f => { f.facts.traffic_facts[1].dns_status = "shared"; }],
    ["named successor", f => { f.name(1, "other.example.invalid"); }],
    ["new stream", f => { f.raw.flow_samples[1].stream_key = "cafe7a66eafb093e"; }],
    ["new birth", f => { f.raw.flow_samples[1].connection_start_utc = iso(Date.parse(f.raw.flow_samples[1].connection_start_utc) + 1000); }],
    ["different port", f => { f.facts.traffic_facts[1].destination_port = f.raw.flow_samples[1].remote_port = 8443; }],
    ["udp successor", f => { f.udp(1); }],
  ]) {
    const f = pair();
    f.name(0);
    change(f);
    const state = f.update();
    assert.equal(state.polls[1].evidence.tcpCarriedBytes, 0, label);
    assert.equal(opportunitiesReport(state).totals.flowBytes, 200, label);
  }
});

test("carry is refused for non-adjacent, same-poll, conflicting, or stale anchors", () => {
  const gap = pair(3);
  const birth = gap.raw.flow_samples[0].ts;
  for (const s of gap.raw.flow_samples) s.connection_start_utc = birth;
  gap.name(0);
  const polls = gap.update().polls;
  assert.equal(polls[1].evidence.tcpCarriedBytes, 100);
  // Exactly 600s from birth, but the anchor poll is no longer the adjacent one.
  assert.equal(polls[2].evidence.tcpCarriedBytes, 0);
  assert.equal(polls[2].signals.earlierStreamBytes, 100);

  const conflict = pair(3);
  for (const s of conflict.raw.flow_samples) s.connection_start_utc = birth;
  conflict.name(0, "a.example.invalid");
  conflict.name(1, "b.example.invalid");
  assert.equal(conflict.update().polls[2].evidence.tcpCarriedBytes, 0);

  // An anchor in the same poll cannot authenticate a successor.
  const same = pair();
  same.name(0);
  const [a, b] = same.facts.traffic_facts, [x, y] = same.raw.flow_samples;
  a.event_ts_utc = b.event_ts_utc;
  x.ts = y.ts;
  same.raw.flow_poll_counts.shift();
  same.raw.flow_poll_counts[0].facts++;
  same.ledger.recent.shift();
  Object.assign(same.ledger.recent[0], { flowBytes: 200, downloadBytes: 200, tcpBytes: 200, facts: 2 });
  Object.assign(same.ledger.recent[0], { namedBytes: 100, gapBytes: 100 });
  const p = same.update().polls[0];
  assert.equal(p.evidence.tcpCarriedBytes, 0);
  assert.equal(p.signals.earlierStreamBytes, 0);

  const reversed = pair();
  reversed.name(0);
  reversed.facts.traffic_facts.reverse();
  assert.equal(reversed.update().polls[1].evidence.tcpCarriedBytes, 100);

  const stale = pair();
  const early = iso(Date.parse(stale.raw.flow_samples[0].connection_start_utc) - 600_000);
  for (const s of stale.raw.flow_samples) s.connection_start_utc = early;
  stale.name(0);
  const sp = stale.update().polls[1];
  assert.equal(sp.evidence.tcpCarriedBytes, 0);
  assert.equal(sp.signals.earlierStreamBytes, 100);
});

test("full UDP evidence is a strict diagnostic partition of the existing signal", () => {
  for (const [label, field, add] of [
    ["no answers", "fullUdpNoPeerBytes", () => {}],
    ["one prebirth answer", "fullUdpOnePeerBytes", f => f.answer(0, 9000, host)],
    ["window edge", "fullUdpOnePeerBytes", f => f.answer(0, 600_000, host)],
    ["expired", "fullUdpOutsideBytes", f => f.answer(0, 600_001, host)],
    ["future", "fullUdpOutsideBytes", f => f.answer(0, -1, host)],
    ["other client", "fullUdpNoPeerBytes", f => f.answer(0, 9000, host, { client_ip: "192.0.2.55" })],
    ["other address", "fullUdpNoPeerBytes", f => f.answer(0, 9000, host, { answer_ip: "198.51.100.11" })],
    ["conflict", "fullUdpConflictBytes", f => { f.answer(0, 9000, host); f.answer(0, 1000, "other.example.invalid"); }],
    ["same name twice", "fullUdpOnePeerBytes", f => { f.answer(0, 9000, host); f.answer(0, 1000, host); }],
    ["mixed ages", "fullUdpOnePeerBytes", f => { f.answer(0, 9000, host); f.answer(0, 600_001, "old.example.invalid"); }],
  ]) {
    const f = fixture(now, 1);
    f.udp(0);
    add(f);
    const p = f.update().polls[0];
    assert.equal(p.signals.fullUdpBytes, 100, label);
    const expected = zeroEvidence();
    expected[field] = 100;
    assert.deepEqual(p.evidence, expected, label);
    const report = opportunitiesReport(f.update());
    assert.equal(report.totals.flowBytes, 100, label);
    assert.equal(report.totals.namedBytes, 0, label);
    assert.equal(report.transport.udp.unnamedBytes, 100, label);
  }
});

test("confirmed full-tunnel names, legacy absence and bad partitions are distinct", () => {
  const f = fixture(now, 1);
  f.udp(0);
  f.name(0);
  const state = f.update();
  assert.equal(opportunitiesReport(state).evidence.fullUdpHostBytes, 100);
  assert.equal(state.polls[0].signals.fullUdpBytes, 0);
  const e = state.polls[0].evidence;
  for (const patch of [{ fullUdpOnePeerBytes: 1 }, { tcpCarriedBytes: 1 }, { client: 1 },
                       { fullUdpHostBytes: -1 }, { fullUdpDnsBytes: 1 }]) {
    state.polls[0].evidence = { ...e, ...patch };
    assert.throws(() => opportunitiesReport(state));
  }
  delete state.polls[0].evidence;
  assert.equal(opportunitiesReport(state).evidence, null);
  const next = fixture(now + period, 1);
  next.ledger.recent.unshift(...f.ledger.recent);
  const report = opportunitiesReport(next.update(state), false, now + period);
  assert.equal(report.evidence.polls, 1);
  assert.equal(report.polls, 2);
});

function mail() {
  const f = fixture(now, 1);
  const row = f.facts.traffic_facts[0], sample = f.raw.flow_samples[0];
  row.destination_port = "993";
  sample.remote_port = 993;
  const answer = (age, extra = {}) => f.answer(0, age, "IMAP.Mail.Ru.", { client_ip: "192.0.2.55", ...extra });
  return { ...f, row, sample, answer };
}

test("mail service estimates never credit another client's name, app, or device counter", () => {
  const f = mail();
  f.facts.traffic_facts.push({ fact_id: "counter", evidence_level: "lan_device_route_counter", bytes: 8900 });
  f.facts.collector_metrics.source_row_counts.traffic_facts++;
  const baseline = opportunitiesReport(f.update());
  f.answer(600_000);
  f.answer(600_000);
  const one = opportunitiesReport(f.update());
  assert.equal(one.serviceHints.mailSingle.bytes, 100);
  assert.equal(one.serviceHints.mailRepeated.bytes, 0);
  f.answer(10_000);
  const original = structuredClone(f.facts);
  const state = f.update(), result = opportunitiesReport(state);
  assert.deepEqual(result.serviceHints.mailRepeated, { bytes: 100, uploadBytes: 0, downloadBytes: 100 });
  assert.equal(result.serviceHints.mailSingle.bytes, 0);
  assert.equal(result.serviceHints.polls, 1);
  assert.equal(result.serviceHints.first, result.serviceHints.last);
  assert.equal(result.serviceHints.mailService, undefined);
  assert.equal(opportunitiesReport(state, true).serviceHints.mailService, "Mail.ru IMAP");
  assert.deepEqual(result.totals, baseline.totals);
  assert.deepEqual(result.observed, baseline.observed);
  assert.equal(result.totals.namedBytes, 0);
  assert.equal(result.totals.appBytes, 0);
  assert.equal(result.totals.flowBytes, 100);
  assert.equal(result.top.length, 0);
  assert.deepEqual(original, f.facts);
  assert.deepEqual(f.update(state), state);
  for (const marker of ["imap.", "192.0.", "198.51.", "cafe7a", "sample-"]) {
    assert.ok(!JSON.stringify(state).includes(marker));
    assert.ok(!JSON.stringify(result).includes(marker));
  }
});

test("mail requires a unique exact A record before birth and a clean, matching stream", () => {
  for (const [label, change] of [
    ["port only", () => {}],
    ["expired", f => f.answer(600_001)],
    ["future", f => f.answer(-1)],
    ["simultaneous", f => f.answer(0)],
    ["other endpoint", f => f.answer(9000, { answer_ip: "198.51.100.11" })],
    ["spoofed suffix", f => f.answer(9000, { domain: "imap.mail.ru.example.invalid" })],
    ["extra label", f => f.answer(9000, { domain: "cdn.imap.mail.ru" })],
    ["not a reply", f => f.answer(9000, { event_type: "query" })],
    ["resolver failure", f => f.answer(9000, { status: "error" })],
    ["wrong family", f => f.answer(9000, { qtype: "AAAA" })],
    ["weak clock", f => f.answer(9000, { ts_source: "server" })],
    ["conflict", f => { f.answer(9000); f.answer(1000, { domain: "other.example.invalid" }); }],
    ["simultaneous conflict", f => { f.answer(9000); f.answer(0, { domain: "other.invalid" }); }],
    ["bad clock", f => f.answer(9000, { ts: "yesterday" })],
    ["missing peer", f => f.answer(9000, { client_ip: "" })],
    ["copied candidates", f => { f.answer(9000); f.row.dns_candidate_domains = ["other.invalid"]; }],
    ["earlier competing name", f => { f.answer(9000, { domain: "other.example.invalid" }); f.answer(1000); }],
    ["absent birth", f => { f.answer(9000); delete f.sample.connection_start_utc; }],
    ["absent stream", f => { f.answer(9000); delete f.sample.stream_key; }],
    ["invalid source", f => { f.answer(9000); f.sample.name_source = "invalid"; }],
    ["copied SNI", f => { f.answer(9000); f.row.sni = "imap.mail.ru"; }],
    ["spoofed sample host", f => { f.answer(9000); f.sample.connection_name = "imap.mail.ru"; }],
    ["shared", f => { f.answer(9000); f.row.dns_status = "shared"; }],
    ["different port", f => { f.answer(9000); f.row.destination_port = f.sample.remote_port = 443; }],
    ["UDP", f => { f.udp(0); f.answer(9000); }],
    ["private target", f => {
      f.row.destination_ip = f.row.destination = f.sample.remote_ip = "10.0.0.3";
      f.answer(9000);
    }],
  ]) {
    const f = mail();
    change(f);
    const hints = opportunitiesReport(f.update()).serviceHints;
    assert.equal(hints.mailSingle.bytes + hints.mailRepeated.bytes, 0, label);
  }
  const named = mail();
  named.name(0, "youtube.com", "appBytes");
  named.answer(9000);
  const result = opportunitiesReport(named.update());
  assert.equal(result.totals.appBytes, 100);
  assert.equal(result.serviceHints.mailSingle.bytes, 0);
});

test("mail observations count seconds, exclude the birth second and freeze the first view", () => {
  const f = mail();
  const birth = Math.floor(Date.parse(f.sample.connection_start_utc) / 1000) * 1000 + 500;
  f.sample.connection_start_utc = iso(birth);
  f.answer(200);
  assert.equal(opportunitiesReport(f.update()).serviceHints.mailSingle.bytes, 0);
  f.answer(3600);
  f.answer(3900);
  const saved = f.update();
  assert.equal(opportunitiesReport(saved).serviceHints.mailSingle.bytes, 100);
  f.answer(8200);
  assert.deepEqual(f.update(saved), saved);
  assert.equal(opportunitiesReport(f.update()).serviceHints.mailRepeated.bytes, 100);
});

function together(port = 53123, split = false) {
  const f = fixture(now, 2);
  for (const i of [0, 1]) {
    f.udp(i);
    const r = f.facts.traffic_facts[i], s = f.raw.flow_samples[i];
    r.client_ip = r.client_key = s.client_ip = "192.0.2." + (10 + i);
    r.destination_port = s.remote_port = port;
  }
  if (!split) {
    const [a,b] = f.facts.traffic_facts;
    const [x,y] = f.raw.flow_samples;
    a.event_ts_utc = x.ts = b.event_ts_utc;
    a.bytes_up = x.out_bytes = 70;
    a.bytes_down = x.in_bytes = 30;
    f.raw.flow_poll_counts.shift();
    f.raw.flow_poll_counts[0].facts++;
    f.ledger.recent.shift();
    Object.assign(f.ledger.recent[0], { flowBytes: 200, udpBytes: 200, uploadBytes: 70, downloadBytes: 130, facts: 2 });
    assert.equal(x.ts, y.ts);
  }
  return f;
}

test("high UDP is a same-poll observation, never evidence of a particular service", () => {
  for (const port of [49152, 65535]) {
    const f = together(port);
    const report = opportunitiesReport(f.update());
    assert.deepEqual(report.serviceHints.sharedUdp, { bytes: 200, uploadBytes: 70, downloadBytes: 130 });
    assert.equal(report.totals.namedBytes, 0);
    assert.equal(report.totals.appBytes, 0);
    assert.equal(report.transport.udp.unnamedBytes, 200);
    assert.equal(report.serviceHints.mailSingle.bytes, 0);
    assert.equal(JSON.stringify(report).includes("192.0.2."), false);
  }
  for (const change of [
    (r,s) => { r.destination_ip = r.destination = s.remote_ip = "198.51.100.11"; },
    (r,s) => { r.destination_port = s.remote_port = 53124; },
    (r,s) => { r.client_ip = r.client_key = s.client_ip = "192.0.2.10"; },
    (r,s) => { r.client_key = s.client_key = "192.0.2.10"; },
    (r,s) => { delete s.stream_key; },
    r => { r.sni = "video.example.invalid"; },
  ]) {
    const f = together();
    change(f.facts.traffic_facts[1], f.raw.flow_samples[1]);
    assert.equal(opportunitiesReport(f.update()).serviceHints.sharedUdp.bytes, 0);
  }
  for (const f of [together(49151), together(65536), together(53000, true)]) {
    assert.equal(opportunitiesReport(f.update()).serviceHints.sharedUdp.bytes, 0);
  }
});

test("old states have no service estimate, invalid or surplus bytes fail closed", () => {
  const f = together();
  for (const change of [
    h => h.sharedUdp.downloadBytes++,
    h => h.sharedUdp.uploadBytes = -1,
    h => h.sharedUdp.client = "unexpected",
    h => h.mailRepeated.uploadBytes = 1,
    h => h.unexpected = {},
    h => delete h.mailSingle,
  ]) {
    const state = f.update();
    change(state.polls[0].serviceHints);
    assert.throws(() => opportunitiesReport(state));
  }
  const old = f.update();
  delete old.polls[0].serviceHints;
  assert.equal(opportunitiesReport(old).serviceHints, null);
  const recent = fixture(now + period, 1);
  recent.ledger.recent.unshift(f.ledger.recent[0]);
  const report = opportunitiesReport(recent.update(old), false, now + period);
  assert.equal(report.polls, 2);
  assert.equal(report.serviceHints.polls, 1);
  assert.equal(report.serviceHints.sharedUdp.bytes, 0);
});

test("all byte buckets reconcile with the production gate without counting providers as apps", () => {
  const { name, udp, raw, facts, update } = fixture();
  name(0); name(1); name(2, "youtube.com", "appBytes"); name(3, "cdn.cloudfront.net", "providerBytes");
  name(4, "background.invalid", "backgroundBytes");
  facts.traffic_facts[4].traffic_class = "service_system";
  udp(5);
  facts.traffic_facts[6].dns_status = "shared";
  raw.flow_samples[7].name_source = "invalid";
  delete raw.flow_samples[8].connection_start_utc;
  const state = update(), result = opportunitiesReport(state);
  assert.deepEqual(result.reasons, { shared: 100, rejected: 100, noStart: 100, noNameAtStart: 100 });
  assert.equal(result.signals.fullUdpNoClientAnswerBytes, 100);
  assert.equal(result.signals.fullUdpProbeBytes, 100);
  assert.equal(result.signals.tcpTlsProbeBytes, 0);
  assert.equal(result.top.length, 1);
  assert.equal(result.top[0].slots, 2);
  assert.equal(result.top[0].peakBytes, 100);
  assert.equal(result.top[0].hostBytes, 200);
  assert.equal(result.top[0].scenarios.ifConfirmed.appPct, 60);
  assert.equal(result.probeScenarios.at(-1).domainPct, 66.67);
  assert.equal(opportunitiesReport(state, true).top[0].name, host);
  for (const marker of [host, "192.0.2.", "198.51.", "sample-", "cafe7a"]) assert.ok(!JSON.stringify(result).includes(marker));
  assert.equal(opportunitiesReport(state, false, now + 660_000).stale, true);
});

test("transport reasons reconcile by bytes, skipping legacy details instead of treating them as zero", () => {
  const f = fixture();
  f.name(0);
  f.udp(1);
  f.udp(2);
  f.facts.traffic_facts[1].dns_status = "shared";
  const state = f.update();
  const transport = opportunitiesReport(state).transport;
  assert.equal(transport.polls, 9);
  assert.equal(transport.tcp.flowBytes, 700);
  assert.equal(transport.tcp.unnamedBytes, 600);
  assert.equal(transport.tcp.reasons.noNameAtStart, 600);
  assert.equal(transport.udp.unnamedBytes, 200);
  assert.equal(transport.udp.reasons.shared, 100);
  assert.equal(transport.udp.reasons.noNameAtStart, 100);
  delete state.polls[1].byTransport;
  delete state.polls[1].serviceHints;
  const old = opportunitiesReport(state);
  assert.equal(old.polls, 9);
  assert.equal(old.transport.polls, 8);
  assert.equal(old.transport.udp.flowBytes, 100);
  state.polls[2].byTransport.udp.noStart++;
  assert.throws(() => opportunitiesReport(state));
});

test("earlier stream and DNS windows remain separate hypotheses and never add bytes", () => {
  const { name, raw, answer, update } = fixture();
  name(0);
  raw.flow_samples[1].connection_start_utc = raw.flow_samples[0].connection_start_utc;
  raw.flow_samples[2].stream_key = "a".repeat(16);
  answer(0, 620_000, "old.invalid");
  answer(2, 0, host); answer(2, 1, "conflict.invalid");
  answer(5, 800_000, "stranger.invalid", { client_ip: "192.0.2.99" });
  const result = opportunitiesReport(update());
  assert.equal(result.signals.earlierStreamBytes, 100);
  // At poll 4 one reply is exactly 600 s old, the other is 600 s + 1 ms.
  // The same boundary removes just one reply from the 30-minute view at poll 8.
  assert.equal(result.signals.ambiguousAnswerBytes, 200);
  assert.equal(result.signals.priorOnlyBytes, 200);
  assert.equal(result.totals.namedBytes, 100);
  assert.equal(result.totals.appBytes, 0);
});

test("exact replay, overlap, stale and mixed revisions, duplicates and mismatched proofs", () => {
  const a = fixture(), state = a.update();
  assert.deepEqual(a.update(state), state);
  const b = fixture(now + period);
  b.ledger.recent.unshift(a.ledger.recent[0]);
  const next = b.update(state);
  assert.equal(next.polls.length, 10);
  assert.equal(opportunitiesReport(next, false, now + period).missing, 0);
  assert.throws(() => a.update(next));
  for (const change of [
    x => x.ledger.versions.classifier = "bbbbbbb", x => x.ledger.recent[0].verified = false,
    x => x.ledger.recent[0].facts++, x => x.ledger.recent[0].udpBytes++,
    x => x.ledger.recent.push(x.ledger.recent[0]), x => x.ledger.generatedAt = iso(now - 1),
    x => x.raw.flow_poll_counts[0].facts++, x => x.raw.flow_poll_counts.pop(),
    x => x.raw.flow_samples[1].sample_id = x.raw.flow_samples[0].sample_id,
    x => x.raw.flow_samples[1].in_bytes--, x => { x.name(1); x.raw.flow_samples[1].name_source = "invalid"; },
  ]) {
    const broken = fixture();
    change(broken);
    assert.throws(() => broken.update());
  }
  assert.throws(() => updateOpportunities(a.facts, a.ledger, null, now + 900_000));
  const later = fixture(now + 86_400_000);
  assert.equal(later.update(state).polls.length, 9);
  assert.throws(() => a.update({ ...state, since: now }));
  state.polls[0].reasons.noStart = 1;
  assert.throws(() => opportunitiesReport(state));
});

test("reclassified evidence is isolated across overlapping exports without losing later polls", () => {
  const first = fixture(), state = first.update();
  const at = now + period;
  const next = fixture(at);
  next.name(2, "youtube.com", "appBytes");
  next.ledger.recent.unshift(first.ledger.recent[0]);
  const saved = next.update(state);
  assert.ok(saved.polls.every(p => p.time !== state.polls[3].time));
  assert.deepEqual(next.update(saved), saved);
  const r = opportunitiesReport(saved, false, at);
  assert.equal(r.quarantined, 1);
  assert.equal(r.missing, 1);
  assert.equal(r.polls, 9);
  assert.equal(r.totals.flowBytes, 900);
  assert.equal(r.totals.namedBytes, 0);
  assert.equal(r.last, next.ledger.recent.at(-1).time);
  // Neither changed measurements nor a new, unverified attribution may be accepted.
  next.ledger.recent[3].facts++;
  assert.throws(() => next.update(saved));
  next.ledger.recent[3].facts--;
  next.ledger.recent[3].appBytes = 0;
  next.ledger.recent[3].gapBytes = 100;
  assert.throws(() => next.update(saved));
});

test("a stale attribution outside the input no longer blocks publication or counts as measured", () => {
  const first = fixture(), state = first.update();
  const at = now + 20 * period;
  const next = fixture(at);
  first.name(0, "youtube.com", "appBytes");
  next.ledger.recent.unshift(...first.ledger.recent);
  const saved = next.update(state);
  const r = opportunitiesReport(saved, false, at);
  assert.equal(r.quarantined, 1);
  assert.equal(r.polls, 17);
  assert.equal(r.missing, 12);
  assert.equal(r.totals.flowBytes, 1700);
  assert.equal(r.totals.appBytes, 0);
  const later = fixture(at + 86_400_000);
  assert.equal(opportunitiesReport(later.update(saved), false, at + 86_400_000).quarantined, 0);
  const changed = structuredClone(state);
  changed.polls[0].downloadBytes--;
  changed.polls[0].uploadBytes++;
  assert.throws(() => next.update(changed));
});

test("atomic CLI on the real pair format, private output, error redaction and no overwrite", t => {
  const dir = mkdtempSync(join(tmpdir(), "opportunity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [out, input, history] = ["out", "in", "ledger"].map(name => join(dir, name));
  for (const path of [out, input, history]) mkdirSync(path, { mode: 0o700 });
  const tick = Math.floor((now - 65_000) / period) * period + 60_000;
  const f = fixture(tick + 5000);
  f.name(3);
  const { traffic_evidence, ...facts } = f.facts;
  const stamp = facts.generated_at.replace(/[:.]/g, "-");
  const write = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  write(join(input, "traffic_facts-" + stamp + ".json"), facts);
  write(join(input, "traffic_evidence-" + stamp + ".json"), traffic_evidence);
  const ledger = join(history, "release-history.json");
  write(ledger, f.ledger);
  const cli = fileURLToPath(new URL("../bin/traffic-opportunities.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const collect = ["collect", out, input, history];
  assert.equal(run(...collect).status, 0);
  const path = join(out, "opportunities.json");
  const saved = readFileSync(path, "utf8");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!saved.includes("192.0.2."));
  assert.equal(run(...collect).status, 0);
  const publicView = run("report", out).stdout;
  assert.ok(!publicView.includes(host));
  assert.equal(JSON.parse(publicView).serviceHints.polls, 9);
  const first = tick / 1000;
  const env = { ...process.env, NAMES_PILOT_PATTERN: "cycle", TRAFFIC_SERVICE_HOUR: String(first - 2400) };
  const ctx = args => spawnSync(process.execPath, [cli, ...collect], { encoding: "utf8", env: { ...env, ...args } });
  assert.equal(ctx({ NAMES_PILOT_FIRST: String(first) }).status, 1);
  assert.equal(ctx({ TRAFFIC_SERVICE_HOUR: String(first + 1) }).status, 1);
  assert.equal(ctx({ NAMES_PILOT_PATTERN: "paired" }).status, 1);
  assert.equal(readFileSync(path, "utf8"), saved);
  // Admission uses slots aligned to sampler time, never an arbitrary wall time.
  const testOut = join(dir, "trial");
  mkdirSync(testOut, { mode: 0o700 });
  const hour = spawnSync(process.execPath, [cli, "collect", testOut, input, history], { encoding: "utf8", env });
  assert.equal(hour.status, 0, hour.stderr);
  const report = JSON.parse(run("report", testOut).stdout);
  assert.equal(report.serviceHints, null);
  assert.deepEqual(report.observed, JSON.parse(publicView).observed);
  assert.equal(report.serviceHour.polls, 8);
  assert.equal(report.serviceHour.otherNamedBytes, 100);
  assert.equal(report.serviceHour.catalogPolls, 0);
  assert.equal(JSON.parse(run("report", out, "--private").stdout).top[0].name, host);
  chmodSync(ledger, 0o644);
  for (const args of [collect, ["report", out, "--unsafe"], ["collect", out, input, out]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(host));
  }
  assert.equal(readFileSync(path, "utf8"), saved);
});

test("timer runs once after each feed with a sandboxed writer and a separate read-only report", t => {
  const root = mkdtempSync(join(tmpdir(), "opportunities-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vps = path => readFileSync(new URL("../vps/" + path, import.meta.url), "utf8").replaceAll("\r", "");
  assert.match(vps("ghostroute-traffic-opportunities.timer"), /OnCalendar=\*-\*-\* \*:04\/5:20 UTC/);
  assert.match(vps("ghostroute-traffic-opportunities.service"), /opportunities\.sh collect\n/);
  for (const dir of ["vps", "active-ti", "out", "in", "ledger"]) mkdirSync(join(root, dir));
  const script = join(root, "vps/opportunities.sh");
  const source = vps("opportunities.sh")
    .replace("/opt/ghostroute-traffic-intelligence", root + "/active-ti")
    .replace("/var/lib/ghostroute-traffic-opportunities", root + "/out")
    .replace("/var/lib/ghostroute-traffic-feed", root + "/in")
    .replace("/opt/ghostroute-console/data/traffic-types", root + "/ledger")
    .replace("/proc/meminfo", root + "/mem");
  writeFileSync(script, source);
  writeFileSync(join(root, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  writeFileSync(join(root, "df"), '#!/bin/sh\necho FS 0 0 3000000\n', { mode: 0o700 });
  writeFileSync(join(root, "mem"), "MemAvailable: 2000000\n");
  writeFileSync(join(root, "source"), revision);
  writeFileSync(join(root, "active-ti/active"), revision);
  const run = (...args) => spawnSync("sh", [script, ...args], { encoding: "utf8",
    env: { ...process.env, PATH: root + ":" + process.env.PATH } });
  const result = run("collect");
  assert.equal(result.status, 0, result.stderr);
  for (const required of ["--network\nnone", "--read-only", "--memory\n448m", "--memory-swap\n448m",
    "dst=/in,readonly", "dst=/quality,readonly", "dst=/out\n", "--log-driver\nnone", "--user\n10000:10000"]) {
    assert.ok(result.stdout.includes(required));
  }
  for (const args of [[], ["--private"]]) {
    const report = run("report", ...args);
    assert.equal(report.status, 0);
    assert.match(report.stdout, /dst=\/out,readonly/);
    assert.doesNotMatch(report.stdout, /dst=\/(in|quality)/);
    assert.equal(report.stdout.includes("--private"), args.length > 0);
  }
  assert.notEqual(run("report", "--foo").status, 0);
  writeFileSync(join(root, "mem"), "MemAvailable: 900000\n");
  assert.notEqual(run("collect").status, 0);
  writeFileSync(join(root, "source"), "b".repeat(40));
  assert.notEqual(run("report").status, 0);
});

test("only one older answer for this endpoint and client within the two boundaries", () => {
  function prior(age, overrides, extra) {
    const f = fixture(now, 1);
    f.udp(0);
    f.answer(0, age, "a.example", overrides);
    if (extra) extra(f);
    const result = opportunitiesReport(f.update());
    assert.equal(result.totals.namedBytes, 0);
    assert.equal(result.totals.appBytes, 0);
    return result.signals.priorOnlyBytes;
  }
  for (const [label, age, ov, extra] of [
    ["alternate client IP", 900_000, { client_ip: "203.0.113.9" }],
    ["mismatched answer IP", 900_000, { answer_ip: "198.51.100.7" }],
    ["non-success status", 900_000, { status: "NXDOMAIN" }],
    ["non-client timestamp source", 900_000, { ts_source: "server" }],
    ["stale (>30min)", 3_600_000],
    ["future (negative age)", -1_000],
    ["AT lower boundary 600000 (needs strictly >)", 600_000],
    ["AFTER upper boundary 1800001", 1_800_001],
    ["two different old answers", 700_000, undefined, (f) => f.answer(0, 800_000, "b.example")],
    ["recent reply alongside old one", 900_000, undefined, (f) => f.answer(0, 1_000, "a.example")],
  ]) {
    assert.equal(prior(age, ov, extra), 0, label);
  }
  assert.equal(prior(600_001), 100);
  assert.equal(prior(1_800_000), 100);
});

test("reused stream key with a different birth cannot inherit an earlier name", () => {
  const { name, update } = fixture();
  name(0);
  const r = opportunitiesReport(update());
  assert.equal(r.totals.namedBytes, 100);
  assert.equal(r.totals.appBytes, 0);
  assert.equal(r.signals.earlierStreamBytes, 0);
});

const s = (domainPct, appPct, appTotalPct) => ({ domainPct, appPct, appTotalPct });

test("denominators: withoutCandidate shrinks F and H; ifConfirmed grows only A", () => {
  assert.deepEqual(sensitivity({ flowBytes: 1000, namedBytes: 500, appBytes: 250 }, 100), {
    observed: s(50, 50, 25),
    withoutCandidate: s(44.44, 62.5, 27.78), // 400/900, 250/400, 250/900
    ifConfirmed: s(50, 70, 35), // H,F unchanged; A=350
  });
});

test("F=H and C=H zeroes both F' and H' in withoutCandidate", () => {
  assert.deepEqual(sensitivity({ flowBytes: 50, namedBytes: 50, appBytes: 0 }, 50), {
    observed: s(100, 0, 0),
    withoutCandidate: s(null, null, null),
    ifConfirmed: s(100, 100, 100),
  });
});


test("reject invalid byte subsets and non-integer counts", () => {
  const base = { flowBytes: 100, namedBytes: 50, appBytes: 20 };
  for (const [totals, value] of [[base,-1], [base,31], [base,0.5], [{ ...base, flowBytes: 2**53 }, 1],
    [{ ...base, namedBytes: 10 },0], [{ ...base, namedBytes: 101 },0]]) {
    assert.throws(() => sensitivity(totals, value), RangeError);
  }
});

import { comparePilot } from "../lib/names-pilot.mjs";
import { parseEnvelope, phase } from "../lib/pilot-evidence.mjs";

function pilotCase() {
  const first = 1770000060, start = first * 1000, now = start + 9 * period + 5000;
  const f = fixture(now);
  const lists = { revision: "a".repeat(40), fetchedAt: start, sources: {
    youtube: "youtube.com", zoom: "zoom.com.cn", telegram: "telegram.dog" } };
  const networks = { version: 1, generatedAt: iso(start), prefixTime: iso(start), originChecksum: "f".repeat(64),
    origins: [[0, 0xffffffff, "google"]], google: [[0, 0xffffffff]], cloud: [[0, 1]] };
  const media = { reviewedAt: start, expiresAt: start + 86400_000,
    zoom: ["192.0.2.0/24"], teams: ["198.51.100.0/24"] };
  const stamp = first + 270;
  const text = "names-v1 " + first + "\n@ " + first + " 1 0 0\nD " + first +
    " complete 1 200000 1100 5\n" + stamp + "|192.0.2.10|198.51.100.10|www.youtube.com|60\n";
  const config = { first, now: now + 30000, lists, media, networks, evidence: parseEnvelope(text, first) };
  return { f, config, text, run: (prior, extra) => comparePilot(f.facts, f.update(), prior, { ...config, ...extra }) };
}

test("pilot compares the frozen catalog and native observations on the same nine verified polls", () => {
  const { f, run, config } = pilotCase();
  f.name(1, "zoom.com.cn");
  const baseline = f.update();
  const result = run();
  assert.equal(result.verifiedMain, 9);
  assert.equal(result.total.flowBytes, 900);
  assert.equal(result.total.namedBytes, 100);
  assert.equal(result.total.additionalNames, 100);
  assert.equal(result.total.appsOnNewNames, 100);
  assert.equal(result.total.catalogOnly, 100);
  assert.equal(result.total.combinedGain, 200);
  assert.equal(result.total.domainsCandidate, 22.22);
  assert.equal(result.byPhase.dns.peakRssKiB, 1100);
  assert.equal(result.byPhase.udp.domains, null);
  assert.equal(result.missingShadow, 8);
  assert.equal(result.total.evidence, "insufficient_volume");
  assert.doesNotMatch(JSON.stringify(result), /youtube|telegram|192[.]0[.]2|198[.]51[.]100/i);
  assert.deepEqual(run(result), result);
  assert.deepEqual(f.update(), baseline);
  assert.throws(() => run(result, { lists: { ...config.lists, revision: "b".repeat(40) } }));
});

test("late receipt repairs a missing comparison once, without reassigning an existing one", () => {
  const { run, text, config } = pilotCase();
  const initial = run(null, { evidence: new Map() });
  assert.equal(initial.missingShadow, 9);
  const compared = run(initial);
  assert.equal(compared.total.additionalNames, 100);
  const changed = parseEnvelope(text.replace("www.youtube.com", "different.example.invalid"), config.first);
  assert.deepEqual(run(compared, { evidence: changed }), compared);
  for (const fields of ["2 0 0", "1 1 0", "1 0 1"]) {
    const report = run(null, { evidence: parseEnvelope(text.replace("1 0 0\n", fields + "\n"), config.first) });
    assert.equal(report.total.additionalNames, 0);
    assert.equal(report.total.reasons.bad_handoff, 1);
  }
  assert.equal(run(null, { first: config.first + 300 * 60 }).verifiedMain, 0);
});

test("a stopped diagnostic retains the byte control and old hints stop exactly at cutoff", () => {
  const { f, run, config } = pilotCase();
  const epoch = config.first;
  const evidence = parseEnvelope("names-v1 " + epoch + "\n@ " + epoch + " 1 0 0\nD " + epoch +
    " start_memory 0 170000 1200 1\n", epoch);
  const result = run(null, { evidence });
  assert.equal(result.total.reasons.start_memory, 1);
  assert.equal(result.total.completed, 0);
  assert.equal(result.total.additionalNames, 0);
  const state = updateOpportunities(f.facts, f.ledger, null, config.now, (epoch + 900) * 1000);
  assert.equal(state.polls.filter(p => p.serviceHints).length, 2);
  assert.equal(state.polls.length, 9);
  assert.equal(opportunitiesReport(state, false, config.now).serviceHints.polls, 2);
});

test("interleaved receipts cover a full cycle without reusing the sequential plan", () => {
  const { config, run } = pilotCase();
  const { first } = config;
  const phases = { udp: 0, tcp: 0, dns: 0 };
  for (let i = 0; i < 60; i++) {
    const epoch = first + i * 300;
    const mode = ["udp", "tcp", "dns", "udp", "tcp"][i % 5];
    assert.equal(phase(first, epoch, true), mode);
    const line = mode === "dns" ? "D " + epoch + " no_refusal 0 0 0 0" :
      JSON.stringify({ version: 1, epoch, status: "skipped", reason: "start_memory", starts: 0, records: [] });
    const text = "names-v2 " + first + "\n@ " + epoch + " 1 0 0\n" + line + "\n";
    assert.throws(() => parseEnvelope(text, first));
    assert.throws(() => parseEnvelope(text.replace(/no_refusal|start_memory/, "ok"), first, true));
    const receipt = parseEnvelope(text, first, true).get(epoch);
    assert.equal(receipt.mode, mode);
    phases[receipt.mode]++;
  }
  assert.deepEqual(phases, { udp: 24, tcp: 24, dns: 12 });
  assert.throws(() => run(null, { interleaved: true }));
  assert.throws(() => run(run(), { interleaved: true, evidence: new Map() }));
});

test("TCP diagnostics use the same birth window as the credit decision and keep main bytes", () => {
  const { config, f, run } = pilotCase();
  const epoch = config.first + 300;
  f.raw.flow_samples[1].connection_start_utc = iso((epoch - 1) * 1000);
  f.raw.flow_samples[3].remote_port = f.facts.traffic_facts[3].destination_port = 8080;
  const opts = { interleaved: true, evidence: new Map() };
  const report = run(null, opts);
  assert.equal(report.rows[1].eligibleBytes, 0);
  assert.equal(report.total.flowBytes, 900);
  assert.equal(report.total.tcpUnresolved.non_443_bytes, 100);
  assert.equal(report.total.tcpUnresolved.prior_interval_birth_bytes, 100);
  assert.equal(report.total.tcpUnresolved.eligible_tcp_bytes, 700);
  assert.equal(report.total.tcpUnresolved.direct_bytes, 900);
  assert.equal(report.total.additionalNames, 0);
  assert.equal(report.byPhase.tcp.tcpUnresolved.eligible_tcp_bytes, 200);
  assert.deepEqual(run(report, opts), report);
});

test("day pilot bounds include the last DNS slot and reject a short envelope or extra slot", () => {
  const { config: { first } } = pilotCase();
  const day = i => {
    const t = first + i * 300;
    return "names-v3 " + first + "\n@ " + t + " 1 0 0\nD " + t + " complete 0 190000 500 1\n";
  };
  assert.equal(parseEnvelope(day(287), first, true, 288).get(first + 86100).mode, "dns");
  assert.throws(() => parseEnvelope(day(287), first, true));
  assert.throws(() => parseEnvelope(day(287).replace("names-v3", "names-v2"), first, true, 288));
  assert.throws(() => parseEnvelope(day(292), first, true, 288));
  assert.throws(() => parseEnvelope(day(287), first, true, 289));
});

test("a full day survives rolling expiry only with the original independently verified totals", () => {
  const { config } = pilotCase();
  const { first } = config;
  const retained = [];
  let previous, running;
  const tick = i => {
    const at = first * 1000 + i * period + 5000;
    const f = fixture(at);
    const last = retained.at(-1)?.time ?? 0;
    retained.push(...f.ledger.recent.filter(row => row.time > last));
    f.ledger.recent = retained;
    running = updateOpportunities(f.facts, f.ledger, running, at, 0);
    return f;
  };
  function compare(f, at) {
    return comparePilot(f.facts, running, previous, { ...config, interleaved: true, slots: 288,
      evidence: new Map(), quality: f.ledger, now: at, media: { ...config.media, expiresAt: first * 1000 + 2 * 86400_000 } });
  }
  for (let i = 9; i <= 288; i += 9) {
    previous = compare(tick(i), first * 1000 + i * period + 36000);
  }
  assert.equal(previous.verifiedMain, 288);
  assert.equal(previous.final, false);
  const end = first + 86400;
  const f = tick(290);
  assert.equal(running.polls.length, 288);
  assert.ok(running.polls[0].time > previous.rows[0].time);
  const instant = (end + 720) * 1000;
  assert.equal(compare(f, instant - 1).final, false);
  const result = compare(f, instant);
  assert.equal(result.final, true);
  assert.equal(result.status, "inconclusive");
  assert.equal(result.total.flowBytes, 28800);
  assert.equal(result.missingMain, 0);
  assert.equal(result.missingShadow, 288);
  assert.deepEqual(Object.values(result.byPhase).map(p => p.polls), [58, 115, 115]);
  const firstProof = retained[0];
  for (const change of [{ facts: 2 }, { verified: false }, { versions: {} }, { namedBytes: 1, gapBytes: 1 }]) {
    retained[0] = { ...firstProof, ...change };
    assert.throws(() => compare(f, instant));
  }
  retained.shift();
  assert.throws(() => compare(f, instant));
});

function rollover(count = 1) {
  const midnight = Date.parse("2026-01-03T21:00:00Z");
  const f = fixture(midnight + 65_000 + (count - 1) * period, count);
  Object.assign(f.raw.window, { timezone: "Europe/Moscow", start_ts_utc: iso(midnight),
    end_ts_utc: iso(midnight + 86400_000) });
  const prior = fixture(midnight + 65_000 - period, 9 - count);
  f.raw.flow_poll_counts.unshift(...prior.raw.flow_poll_counts);
  f.ledger.recent.unshift(...prior.ledger.recent);
  return f;
}

test("all eight midnight tails are reconciled without moving old receipts into today", () => {
  for (let count = 1; count <= 9; count++) {
    const f = rollover(count);
    const before = JSON.stringify(f.raw);
    assert.deepEqual(f.update().polls.map(p => p.time), f.ledger.recent.slice(-count).map(p => p.time));
    assert.equal(JSON.stringify(f.raw), before);
  }
  const drift = rollover();
  drift.ledger.recent[0].time += 1000;
  drift.raw.flow_poll_counts[0].ts = iso(drift.ledger.recent[0].time);
  assert.equal(drift.update().polls.length, 1);
});

test("rollover rejects duplicate, stale, unverified, misplaced and inconsistent receipts", () => {
  for (const change of [
    f => f.raw.flow_poll_counts[0].ts = f.raw.flow_poll_counts.at(-1).ts,
    f => f.ledger.recent.shift(),
    f => f.ledger.recent[0].verified = false,
    f => f.ledger.recent[0].facts++,
    f => f.ledger.recent[0].downloadBytes++,
    f => f.ledger.recent.at(-1).facts++,
    f => f.raw.flow_poll_counts.pop(),
    f => f.raw.flow_poll_counts[2].facts = "1",
    f => f.raw.window.start_ts_utc = iso(f.ledger.recent[0].time - 60_000),
    f => { f.ledger.recent[0].time -= 3600_000; f.raw.flow_poll_counts[0].ts = iso(f.ledger.recent[0].time); },
  ]) {
    const f = rollover();
    change(f);
    assert.throws(f.update);
  }
});


import { createHash } from "node:crypto";

function pairedCase() {
  const { f, config, run } = pilotCase();
  const { first } = config;
  const epoch = first + 300;
  f.raw.observer_intervals = [{ epoch: epoch + 300, reason: "complete" }];
  const born = epoch + 290, host = "www.youtube.com";
  for (const i of [1,2,3,4]) {
    const s = f.raw.flow_samples[i];
    s.connection_start_utc = iso(born * 1000);
    s.remote_port = 993;
    f.facts.traffic_facts[i].destination_port = "993";
  }
  const sample = f.raw.flow_samples[1], key = sample.stream_key;
  const proof = createHash("sha256").update([sample.client_ip, sample.remote_ip, 993, "tcp", key, born].join("|")).digest("hex");
  const rec = { key, proof, host, born, at: born, source: "tls" };
  const tcp = { version: 1, epoch, starts: 1, status: "complete", reason: "ok", records: [rec] };
  const text = () => "names-v4 " + first + "\n@ " + (epoch + 600) + " 1 0 0 1\n" +
    JSON.stringify({ ...tcp, epoch: epoch + 600, records: [] }) +
    "\n@ " + epoch + " 1 0 0 1\n" + JSON.stringify(tcp) + "\n@ " + (epoch + 300) +
    " 1 0 0 1\nD " + (epoch + 300) + " no_refusal 0 0 0 0 201000 184000\n";
  function compare(previous = null, batch = text()) {
    const evidence = parseEnvelope(batch, first, true, 288, true);
    return run(previous, { evidence, interleaved: true, slots: 288, paired: true, quality: f.ledger });
  }
  return { f, compare, rec, config, text, epoch };
}

test("paired TLS credits only one proved stream and at most two contiguous subsequent polls", () => {
  const { compare, f, rec } = pairedCase();
  const snapshot = JSON.stringify(f.facts);
  const a = compare();
  assert.equal(a.total.flowBytes, 900);
  assert.equal(a.total.additionalNames, 300);
  assert.equal(a.comparison.mailCandidateBytes, 400);
  assert.equal(a.comparison.mailConfirmedBytes, 300);
  assert.equal(a.comparison.directNames, 100);
  assert.equal(a.comparison.continuedNames, 200);
  assert.equal(a.comparison.continuedApps, 200);
  assert.equal(a.rows[2].entryRamKiB, 201000);
  assert.equal(a.rows[2].exitRamKiB, 184000);
  assert.deepEqual(Object.values(a.comparison.all).map(m => m.namedBytes), [0,0,100,300]);
  assert.deepEqual(Object.values(a.comparison.withoutLargest).map(m => m.flowBytes), [800,800,800,800]);
  assert.deepEqual(a.comparison, compare(a).comparison);
  for (const sensitive of [rec.host, rec.key, rec.proof, f.raw.flow_samples[0].client_ip]) {
    assert.ok(!JSON.stringify(a).includes(sensitive));
  }
  assert.equal(JSON.stringify(f.facts), snapshot);
  a.rows[1].continuedApps++;
  assert.throws(() => compare(a));
});

test("paired stream cannot cross changed owners, skipped intervals, DNS conflicts or a bad proof", () => {
  for (const change of [h => h.proof = "0".repeat(64), h => h.source = "both"]) {
    const f = pairedCase();
    change(f.rec);
    assert.equal(f.compare().total.additionalNames, 0);
  }
  const { compare, text, f, epoch } = pairedCase();
  const broken = text().replace("@ " + (epoch + 300) + " 1 0 0 1", "@ " + (epoch + 300) + " 1 0 0 0");
  assert.equal(compare(null, broken).total.additionalNames, 100);
  assert.equal(compare(null, text().replace("no_refusal","memory")).total.additionalNames, 100);
  f.raw.observer_intervals[0].reason = "memory";
  assert.equal(compare().total.additionalNames, 100);
  f.raw.observer_intervals[0].reason = "complete";
  f.facts.traffic_facts[2].dns_candidate_domains = ["ambiguous.example.invalid"];
  assert.equal(compare().total.additionalNames, 100);
  delete f.facts.traffic_facts[2].dns_candidate_domains;
  f.answer(2, -50000, "other.example.invalid");
  assert.equal(compare().total.additionalNames, 100);
});

test("paired evidence version, schedule, expiry and resource fields stay explicit", () => {
  const { config: { first }, text, compare } = pairedCase();
  assert.deepEqual(Array.from({ length: 288 }, (_,i) => phase(first, first + i*300, true, true)),
    Array(144).fill(["dns","tcp"]).flat());
  assert.throws(() => parseEnvelope(text(), first, true, 288));
  assert.throws(() => parseEnvelope(text(), first, true, 60, true));
  for (const batch of [text().replace("names-v4","names-v3"), text().replace("201000","-1"),
    text().replace(" 1 0 0 1\n", " 1 0 0 2\n"), text().replace("201000 184000",""),
    text().replace(String(first + 900), String(first + 86400))]) assert.throws(() => compare(null, batch));
  const result = compare(null, "names-v4 " + first + "\n");
  assert.equal(result.verifiedMain, 9);
  assert.equal(result.missingShadow, 9);
  assert.equal(result.total.additionalNames, 0);
  assert.equal(compare(result).total.additionalNames, 300);
});

test("paired recurring TCP destinations explain volume but earn no credit", () => {
  const { f, compare } = pairedCase();
  for (const i of [1,2]) {
    f.raw.flow_samples[i].remote_port = 8443;
    f.facts.traffic_facts[i].destination_port = 8443;
  }
  const report = compare();
  assert.equal(report.comparison.recurringPeerBytes, 100);
  assert.equal(report.total.additionalNames, 0);
  assert.equal(report.total.combinedGain, 0);
});


test("paired day closes all 288 controls, including overnight, after the oldest inputs expire", () => {
  const { config } = pilotCase(), { first } = config;
  const bytes = 11 * 1024 * 1024;
  const retained = [];
  let previous, running;
  for (let i = 3; i <= 291; i += 3) {
    const at = first * 1000 + i * period + 5000;
    const f = fixture(at, Math.min(i, 9));
    for (const sample of f.raw.flow_samples) sample.in_bytes = sample.total_bytes = bytes;
    for (const row of f.facts.traffic_facts) row.bytes = row.bytes_down = row.direct_bytes = bytes;
    for (const row of f.ledger.recent) row.downloadBytes = row.tcpBytes = row.flowBytes = bytes;
    const last = retained.at(-1)?.time ?? 0;
    retained.push(...f.ledger.recent.filter(row => row.time > last));
    f.ledger.recent = retained;
    running = updateOpportunities(f.facts, f.ledger, running, at, 0);
    let text = "names-v4 " + first + "\n";
    for (let k = i - 3; k < Math.min(i, 288); k++) {
      const epoch = first + k*300;
      text += "@ " + epoch + " 1 0 0 1\n";
      text += (k % 2 ? JSON.stringify({ version: 1, epoch, starts: 1, status: "complete", reason: "ok", records: [] })
        : "D " + epoch + " complete 0 190000 1100 5 210000 192000") + "\n";
    }
    previous = comparePilot(f.facts, running, previous, { ...config, interleaved: true, slots: 288, paired: true,
      evidence: parseEnvelope(text, first, true, 288, true), quality: f.ledger, now: at + 31000,
      media: { ...config.media, expiresAt: first * 1000 + 2 * 86400_000 } });
  }
  assert.equal(previous.verifiedMain, 288);
  assert.equal(previous.total.flowBytes, 288*bytes);
  assert.equal(previous.status, "closed");
  assert.equal(previous.missingShadow, 0);
  assert.equal(previous.final, true);
  assert.deepEqual(Object.values(previous.byPhase).map(p => p.completed), [144,144]);
  assert.equal(previous.comparison.withoutLargest.baseline.flowBytes, 287*bytes);
});

test("service hour uses qualified names and sealed flow totals without earning byte credit", () => {
  const close = Math.floor((now - 60_000) / period) * period + 60_000;
  const first = close - 4 * period;
  const f = fixture(close + 5000, 5);
  f.name(0, "swcdn.apple.com", "appBytes"); // baseline, excluded from the service window
  f.name(1, "updates.cdn-apple.com", "backgroundBytes");
  f.name(2, "cdn.apple-dns.net", "backgroundBytes");
  f.udp(3);
  f.udp(4);
  const base = f.update();
  const collected = updateOpportunities(f.facts, f.ledger, null, close + 5000, 0,
    { first, catalog: { lookup: () => "apple" } });
  const result = opportunitiesReport(collected).serviceHour;
  assert.equal(result.polls, 4);
  assert.equal(result.complete, false);
  assert.equal(result.high.updates, 100);
  assert.equal(result.medium.serviceDns, 100);
  assert.equal(result.fullUdpNetworks.apple, 200);
  assert.equal(result.fullUdpUnnamed, 200);
  assert.equal(result.withoutClientDns, 200);
  assert.equal(result.probePool, 200);
  assert.equal(result.flowBytes, 400);
  assert.equal(result.namedBytes, 200);
  assert.equal(result.appBytes, 0);
  assert.equal(collected.polls[0].services, undefined);
  assert.deepEqual(opportunitiesReport(collected).totals, opportunitiesReport(base).totals);
  assert.equal(opportunitiesReport(base).serviceHour, null);
  const replay = updateOpportunities(f.facts, f.ledger, collected, close + 5000, 0, { first });
  assert.deepEqual(opportunitiesReport(replay).serviceHour, result);
  assert.doesNotMatch(JSON.stringify(result), /apple-dns|cdn-apple|192\.0\.2|198\.51\.100/);
  // A corrected ledger quarantines the earlier observation and its context.
  const row = f.ledger.recent[1];
  row.gapBytes = row.namedBytes;
  row.backgroundBytes = 0;
  Object.assign(f.raw.flow_samples[1], { connection_name: host });
  Object.assign(f.facts.traffic_facts[1], { destination: host, connection_host: host });
  const revised = opportunitiesReport(updateOpportunities(f.facts, f.ledger, replay, close + 5000, 0, { first }));
  assert.equal(revised.serviceHour.polls, 3);
  assert.equal(revised.serviceHour.high.updates, 0);
  assert.equal(revised.quarantined, 1);
});
