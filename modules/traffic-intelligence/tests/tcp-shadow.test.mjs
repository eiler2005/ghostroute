import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { compareTcpShadow, parseTcpShadow } from "../lib/tcp-shadow.mjs";

const start = 1_800_000_060;
const client = "192.0.2.10", remote = "198.51.100.10", name = "fixture.invalid";
const iso = sec => new Date(sec * 1000).toISOString();
const streamKey = n => n.toString(16).padStart(16, "0");
const slot = (n, records = [], changes = {}) => ({ version: 1, epoch: start + n * 300,
  status: "complete", reason: "ok", starts: records.length, records, ...changes });
const journal = (...slots) => slots.map(x => JSON.stringify(x)).join("\n");

function fixture(t, path = ":memory:") {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`
    create table traffic_facts(fact_id primary key,event_ts_utc,bytes,snapshot_id,evidence_json,collected_at,evidence_level);
    create table traffic_dns_links(id,client_ip,destination_ip,snapshot_id,collected_at,evidence_json);
    create index expiry on traffic_facts(coalesce(nullif(event_ts_utc,''),collected_at));
  `);
  const factInsert = db.prepare("insert into traffic_facts values(?,?,?,?,?,?,?)");
  const dnsInsert = db.prepare("insert into traffic_dns_links values(?,?,?,?,?,?)");
  let serial = 0;
  function put(n, bytes, changes = {}) {
    const id = `private_sample_${++serial}`, ts = iso(start + (n + 1) * 300 + (changes.pollOffset ?? 0));
    const born = changes.born ?? start + n * 300 + 9;
    const s = {
      sample_id: id, ts, total_bytes: bytes, out_bytes: Math.floor(bytes / 2), in_bytes: Math.ceil(bytes / 2),
      status: "ok", source: "conntrack_connection_delta", allocation_basis: "observed_delta",
      client_ip: client, remote_ip: remote, proto: "tcp", remote_port: 443, connections: 1,
      route_source: "ipset", route_basis: "default_direct", matched_ipset: "",
      connection_start_utc: iso(born), stream_key: streamKey(serial), ...changes.sample,
    };
    const dns = changes.dns, shared = changes.shared;
    const dnsAt = iso(born - (changes.dnsAge ?? 4));
    const atStart = Boolean(changes.dnsAtStart || changes.pinnedDns);
    if (changes.pinnedDns) Object.assign(s, { name_source: "dns_answer", connection_name: dns, name_observed_utc: dnsAt });
    if (shared) {
      s.name_source = "shared";
      const descriptor = shared.map(domain => `4:${domain}`).join(",");
      const payload = ["shared-v1", s.client_ip, s.remote_ip, s.remote_port, s.proto, s.stream_key, born, descriptor];
      s.candidate_digest = changes.badDescriptor ? "0".repeat(64) :
        createHash("sha256").update(payload.join("|")).digest("hex");
      if (!changes.noDescriptor) s.candidate_descriptor = descriptor;
    }
    const fact = {
      fact_id: `private_fact_${serial}`, sample_id: s.sample_id, event_ts_utc: ts,
      evidence_level: "flow_sample", accounting_status: "ok", sources: ["traffic-evidence", s.source],
      allocation_basis: s.allocation_basis, byte_confidence: "observed", client_key: s.client_ip,
      client_ip: s.client_ip, destination_ip: s.remote_ip, destination_port: String(s.remote_port),
      protocol: s.proto, connections: s.connections, bytes, bytes_up: s.out_bytes, bytes_down: s.in_bytes,
      via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: bytes, route: "Unknown",
      route_source: s.route_source, route_basis: s.route_basis, matched_ipset: s.matched_ipset,
      destination_kind: dns || changes.host ? "domain" : "ip", destination: dns || changes.host || s.remote_ip,
      dns_status: dns ? (atStart ? "approximate_ts" : "exact") : shared ? "shared" : "no_match",
      connection_host: changes.host ?? "",
      evidence_json: JSON.stringify({ sample: s }), ...changes.fact,
    };
    if (dns || shared) {
      const linkId = `link_${serial}`, confidence = shared ? "low" : atStart ? "medium" : "high";
      Object.assign(fact, { dns_qname: dns ?? "", dns_link_id: linkId, dns_link_confidence: confidence });
      if (shared) fact.dns_candidate_domains = shared;
      const query = { id: `answer_${serial}`, status: "ok", event_type: "answer", qtype: "A", domain: dns ?? shared[0],
        client_ip: s.client_ip, answer_ip: s.remote_ip, ts: dnsAt, ts_source: "source_seconds" };
      if (shared || changes.pinnedDns) query.source = "connection_registry";
      if (changes.pinnedDns) delete query.qtype;
      const link = { id: linkId, client_ip: s.client_ip, client_key: s.client_ip, destination_ip: s.remote_ip,
        dns_answer_ip: s.remote_ip, destination_port: s.remote_port, protocol: s.proto, flow_event_ts_utc: ts,
        confidence, link_type: shared ? "shared_answer" : atStart ? "connection_start" : "exact_client_ip",
        domain: dns ?? "", dns_event_ts_utc: dnsAt,
        evidence_json: JSON.stringify({ sample_id: s.sample_id, dns_query: query,
          ...(atStart || shared ? { connection_start_utc: s.connection_start_utc } : {}),
          candidate_domains: changes.proofNames ?? shared ?? [dns] }) };
      if (!changes.missingLink) dnsInsert.run(linkId, s.client_ip, s.remote_ip, serial, ts, JSON.stringify(link));
    }
    factInsert.run(fact.fact_id, ts, bytes, serial, JSON.stringify(fact), ts, fact.evidence_level);
    const key = s.stream_key;
    const proof = createHash("sha256").update([s.client_ip, s.remote_ip, s.remote_port, s.proto, key, born].join("|")).digest("hex");
    return { key, born, at: born + 1, host: name, source: "tls", proof };
  }
  const compare = (...slots) => compareTcpShadow(db, journal(...slots), start + 24 * 300 + 30);
  return { db, put, compare };
}

test("paired totals use identical samples, weight by bytes and keep policy intent separate", t => {
  const { put, compare, db } = fixture(t);
  const born = start + 9;
  const tls = put(0, 100, { sample: { route_basis: "managed_domain", matched_ipset: "STEALTH_DOMAINS" } });
  const dns = put(0, 20, { dns: name, fact: { route: "Direct", direct_bytes: 20, unknown_bytes: 0,
    route_status: "verified", route_verification: "verified_direct" } });
  const hostAt = iso(start + 10);
  put(0, 30, { sample: { proto: "udp", name_source: "flow_host", connection_name: name, name_observed_utc: hostAt },
    host: name });
  put(1, 150, { born, sample: { stream_key: tls.key, route_basis: "static_network", matched_ipset: "VPN_STATIC_NETS" } });
  put(1, 700, { sample: { stream_key: streamKey(70), route_basis: "selected_full_vps", matched_ipset: "GR_A_FULL_VPS" } });
  put(2, 400, { born, sample: { stream_key: tls.key } });
  put(3, 500, { born, sample: { stream_key: tls.key } });
  db.exec("pragma query_only=ON");
  const x = compare(slot(0, [tls, dns]), slot(1), slot(3));
  assert.equal(x.pairedSlots, 3);
  assert.equal(x.gaps.reader_missing, 1);
  assert.equal(x.all.bytes, 1500);
  assert.equal(x.all.baselineNamedBytes, 50);
  assert.equal(x.all.candidateNamedBytes, 300);
  assert.equal(x.all.candidateNamedPct, 20);
  assert.equal(x.all.addedNamedBytes, 250);
  assert.equal(x.all.newTcpBytes, 820);
  assert.equal(x.all.newTcpNamedBytes, 120);
  assert.equal(x.all.tcpUnlinkedStartBytes, 700);
  assert.equal(x.all.dnsAgreementBytes, 20);
  assert.equal(x.all.dnsAgreementPct, 100);
  assert.equal(x.byTransport.tcp.baselineNamedPct, 1.36);
  assert.equal(x.byTransport.tcp.candidateNamedPct, 18.37);
  assert.equal(x.byTransport.udp.candidateNamedBytes, 30);
  assert.equal(x.byTransport.udp.addedNamedBytes, 0);
  assert.equal(x.byTrafficRoute.managed.addedNamedBytes, 100);
  assert.equal(x.byTrafficRoute.static.addedNamedBytes, 150);
  assert.equal(x.byTrafficRoute["full-vps"].bytes, 700);
  assert.equal(x.byVerifiedRoute.unverified.addedNamedBytes, 250);
  assert.equal(x.byVerifiedRoute.direct.bytes, 20);
  assert.doesNotMatch(JSON.stringify(x), /fixture|192\.0|198\.51|private_fact|private_sample|0000000000000001/);
});

test("conflicts, shared DNS, ECH, API-only and unverified DNS cannot add shadow bytes", t => {
  const { put, compare } = fixture(t);
  const conflict = put(0, 10, { dns: "different.invalid" });
  const shared = put(0, 15, { sample: { name_source: "shared" },
    fact: { dns_status: "shared", dns_candidate_domains: [name, "different.invalid"] } });
  const ech = { ...put(0, 20), ech: true };
  const collectorConflict = { ...put(0, 25), conflict: true };
  const clash = { ...put(0, 30), source: "clash" };
  const missingLink = put(0, 35, { dns: name, missingLink: true });
  const born = start + 25;
  const laterConflict = put(0, 40, { born });
  put(1, 45, { born, sample: { stream_key: laterConflict.key }, dns: "different.invalid" });
  const both = { ...put(1, 50), source: "both", host: "FIXTURE.INVALID." };
  const laterMalformed = put(0, 55);
  put(3, 60, { born: laterMalformed.born, sample: { stream_key: laterMalformed.key },
    dns: "different.invalid", missingLink: true });
  const x = compare(slot(0, [conflict, shared, ech, collectorConflict, clash, missingLink, laterConflict, laterMalformed]),
    slot(1, [both]), slot(3));
  assert.equal(x.all.baselineNamedBytes, 55);
  assert.equal(x.all.addedNamedBytes, 50);
  assert.equal(x.all.dnsConflictBytes, 55);
  assert.equal(x.all.clashOnlyBytes, 30);
  assert.equal(x.diagnostics.excludedEch, 1);
  assert.equal(x.diagnostics.excludedConflicts, 1);
});

test("exact TLS contradictions remove each proven DNS or host byte from conservative coverage once", t => {
  const { put, compare } = fixture(t);
  const dns = put(0, 40, { dns: "different.invalid" });
  const host = put(0, 60, { host: "different.invalid",
    sample: { name_source: "flow_host", connection_name: "different.invalid", name_observed_utc: iso(start + 10) } });
  const x = compare(slot(0, [dns, host]));
  assert.equal(x.all.baselineNamedBytes, 100);
  assert.equal(x.all.candidateNamedBytes, 100);
  assert.equal(x.all.dnsConflictBytes, 40);
  assert.equal(x.all.conflictingNamedBytes, 100);
  assert.equal(x.all.conservativeNamedBytes, 0);
  assert.equal(x.all.conservativeNamedPct, 0);
  assert.equal(x.slotCounts[0].conflictingNamedBytes, 100);
  assert.equal(x.byTransport.tcp.conflictingNamedBytes, 100);
  assert.equal(x.byTrafficRoute.direct.conservativeNamedBytes, 0);
  assert.equal(x.byVerifiedRoute.unverified.conflictingNamedBytes, 100);
});

test("conservative coverage keeps uncontested proof and accepts only clean shadow additions", t => {
  const { put, compare } = fixture(t);
  const agreement = put(0, 20, { dns: name });
  const contradiction = { ...put(0, 30, { dns: "different.invalid" }), source: "both" };
  const ech = { ...put(0, 40, { dns: "different.invalid" }), ech: true };
  const clash = { ...put(0, 50, { dns: "different.invalid" }), source: "clash" };
  const conflict = { ...put(0, 60, { dns: "different.invalid" }), conflict: true };
  const added = put(0, 80);
  const ambiguous = put(0, 10, { shared: ["alternate.invalid", name] });
  const badProof = { ...put(0, 10, { dns: "different.invalid" }), proof: "a".repeat(64) };
  const badDns = put(0, 100, { dns: "different.invalid", missingLink: true });
  const x = compare(slot(0, [agreement, contradiction, ech, clash, conflict, added, ambiguous, badProof, badDns]));
  assert.equal(x.all.bytes, 400);
  assert.equal(x.all.baselineNamedBytes, 210);
  assert.equal(x.all.candidateNamedBytes, 290);
  assert.equal(x.all.conflictingNamedBytes, 30);
  assert.equal(x.all.sharedDnsConfirmedBytes, 10);
  assert.equal(x.all.conservativeNamedBytes, 260);
  assert.equal(x.all.conservativeNamedPct, 65);
  assert.equal(x.byTransport.udp.conservativeNamedPct, null);
});

test("competing names at either proof layer veto DNS, host and shadow credit", t => {
  const { put, compare } = fixture(t);
  const competing = ["other.invalid", name];
  const a = put(0, 100, { dns: competing[0], dnsAtStart: true, fact: { dns_candidate_domains: competing } });
  const b = put(0, 200, { dns: name, pinnedDns: true, proofNames: competing });
  const c = put(0, 300, { host: name, fact: { dns_candidate_domains: competing },
    sample: { name_source: "flow_host", connection_name: name, name_observed_utc: iso(start + 10) } });
  const d = put(0, 400, { dns: name, fact: { sni: competing[0] } });
  const e = put(0, 500, { dns: name, proofNames: [competing[0]] });
  const x = compare(slot(0, [a, b, c, d, e]));
  assert.equal(x.all.rejectedNameBytes, 1500);
  assert.equal(x.all.baselineNamedBytes, 0);
  assert.equal(x.all.conservativeNamedBytes, 0);
  assert.equal(x.all.addedNamedBytes, 0);
  assert.equal(x.dnsComparison.all.comparableBytes, 0);
});

test("one TCP stream can retain its original answer after DNS eviction without a query type", t => {
  const { put, compare } = fixture(t);
  const first = put(0, 10, { dns: name, dnsAtStart: true });
  put(1, 25, { born: first.born, sample: { stream_key: first.key }, dns: name, pinnedDns: true });
  const x = compare(slot(0, [first]), slot(1));
  assert.equal(x.dnsComparison.byProofType.connectionStart.comparableBytes, 10);
  assert.equal(x.dnsComparison.byProofType.pinnedRegistry.comparableBytes, 25);
  assert.equal(x.dnsComparison.byAgeAtBirth.upTo10s.comparableBytes, 35);
  assert.equal(x.all.dnsAgreementBytes, 35);
  assert.equal(x.all.addedNamedBytes, 0);
  assert.equal(x.diagnostics.matchedStarts, 1);
});

test("the four unnamed causes partition baseline bytes even when a shadow name is added", t => {
  const { put, compare } = fixture(t);
  const tls = put(0, 10);
  put(0, 15, { dns: name });
  put(0, 20, { shared: ["alternate.invalid", name] });
  put(0, 30, { dns: name, missingLink: true });
  put(0, 40, { sample: { connection_start_utc: undefined } });
  put(0, 50, { sample: { proto: "udp" } });
  put(0, 60, { sample: { proto: "udp", name_source: "invalid" } });
  const x = compare(slot(0, [tls]));
  assert.equal(x.all.bytes, 225);
  assert.equal(x.all.baselineNamedBytes, 15);
  assert.equal(x.all.sharedDnsBytes, 20);
  assert.equal(x.all.rejectedNameBytes, 90);
  assert.equal(x.all.unnamedWithoutStartBytes, 40);
  assert.equal(x.all.unnamedAtStartBytes, 60);
  assert.equal(x.all.addedNamedBytes, 10);
  assert.equal(x.byTransport.tcp.unnamedAtStartBytes, 10);
  assert.equal(x.byTransport.udp.rejectedNameBytes, 60);
  assert.equal(x.byTransport.udp.unnamedAtStartBytes, 50);
  assert.equal(x.slotCounts[0].unnamedAtStartBytes, x.all.unnamedAtStartBytes);
  assert.equal(x.dnsComparison.all.comparableBytes, 0);
});

test("DNS comparison reconciles age, proof and disjoint name relation over exact comparable streams", t => {
  const { put, compare } = fixture(t);
  const exact = put(0, 10, { dns: name, dnsAge: 0 });
  const sameApp = { ...put(0, 20, { dns: "my.konami.net.edgekey.net", dnsAge: 10 }), host: "my1.konami.net.edgekey.net" };
  const appVeto = { ...put(0, 30, { dns: "maps.googleapis.com", dnsAtStart: true, dnsAge: 11 }),
    host: "youtube.maps.googleapis.com" };
  const notAncestor = { ...put(0, 40, { dns: "suffix.invalid", pinnedDns: true, dnsAge: 60 }), host: "notsuffix.invalid" };
  const ancestor = { ...put(0, 50, { dns: "child.fixture.invalid", dnsAtStart: true, dnsAge: 61 }), host: name };
  const oldest = put(0, 60, { dns: "other.invalid", pinnedDns: true, dnsAge: 600 });
  const stale = put(0, 600, { dns: "other.invalid", dnsAtStart: true, dnsAge: 601 });
  const malformed = put(0, 100, { dns: "other.invalid", missingLink: true });
  const wrongTuple = { ...put(0, 200, { dns: "other.invalid" }), proof: "a".repeat(64) };
  const duplicate = put(0, 300, { dns: "other.invalid" });
  const ech = { ...put(0, 400, { dns: "other.invalid" }), ech: true };
  const clash = { ...put(0, 500, { dns: "other.invalid" }), source: "clash" };
  const flagged = { ...put(0, 600, { dns: "other.invalid" }), conflict: true };
  const x = compare(slot(0, [exact, sameApp, appVeto, notAncestor, ancestor, oldest, stale, malformed, wrongTuple,
    duplicate, duplicate, ech, clash, flagged]));
  const d = x.dnsComparison;
  const counts = (comparableSamples, comparableBytes, conflictingSamples, conflictingBytes) =>
    ({ comparableSamples, comparableBytes, conflictingSamples, conflictingBytes });
  assert.deepEqual(d.all, counts(6, 210, 5, 200));
  assert.deepEqual(d.byAgeAtBirth, {
    upTo10s: counts(2, 30, 1, 20), over10To60s: counts(2, 70, 2, 70), over60To600s: counts(2, 110, 2, 110),
  });
  assert.deepEqual(d.byProofType, {
    pinnedRegistry: counts(2, 100, 2, 100), exactClientIp: counts(2, 30, 1, 20), connectionStart: counts(2, 80, 2, 80),
  });
  assert.deepEqual(d.byNameRelation, {
    exact: counts(1, 10, 0, 0), sameClientApp: counts(1, 20, 1, 20),
    ancestorOrDescendant: counts(2, 80, 2, 80), other: counts(2, 100, 2, 100),
  });
  for (const axis of [d.byAgeAtBirth, d.byProofType, d.byNameRelation]) {
    for (const key of Object.keys(d.all)) {
      assert.equal(Object.values(axis).reduce((sum, cell) => sum + cell[key], 0), d.all[key]);
    }
  }
  assert.equal(d.all.comparableBytes, x.all.dnsComparedBytes);
  assert.equal(d.all.conflictingBytes, x.all.dnsConflictBytes);
  assert.equal(x.all.addedNamedBytes, 0);
  assert.doesNotMatch(JSON.stringify(d), /fixture|edgekey|googleapis|invalid/);
});

test("duplicate records, stream key reuse and tuple mismatches never borrow names", t => {
  const { put, compare } = fixture(t);
  const duplicated = put(0, 40);
  const reused = put(0, 60);
  put(1, 70, { sample: { stream_key: reused.key, remote_port: 8443 } });
  const wrongTuple = { ...put(0, 80), proof: "a".repeat(64) };
  const unlinked = put(0, 90);
  put(0, 100, { sample: { stream_key: "", connection_start_utc: "" } });
  put(1, 110, { born: unlinked.born });
  const x = compare(slot(0, [duplicated, duplicated, reused, wrongTuple, unlinked]), slot(1));
  assert.equal(x.all.bytes, 550);
  assert.equal(x.all.addedNamedBytes, 90);
  assert.equal(x.all.tcpWithoutStartBytes, 100);
  assert.equal(x.diagnostics.reusedKeys, 2);
  assert.equal(x.diagnostics.incompatibleRecords, 1);
});

test("shared DNS confirmation requires a complete birth descriptor and independent exact TLS", t => {
  const { put, compare } = fixture(t);
  const shared = ["alternate.invalid", name];
  const good = put(0, 10, { shared });
  const gone = put(0, 20, { shared, noDescriptor: true });
  const corrupt = put(0, 30, { shared, badDescriptor: true });
  const unlinked = put(0, 40, { shared, missingLink: true });
  const clash = { ...put(0, 50, { shared }), source: "clash" };
  const ech = { ...put(0, 60, { shared }), ech: true };
  const mismatch = { ...put(0, 70, { shared }), host: "different.invalid" };
  const wrongTuple = { ...put(0, 80, { shared }), proof: "a".repeat(64) };
  const laterMismatch = put(0, 90, { shared });
  const changedCandidates = put(0, 110, { shared });
  put(0, 100, { shared });
  put(1, 200, { shared, born: good.born, sample: { stream_key: good.key } });
  put(1, 300, { shared: ["alternate.invalid", "different.invalid"], born: laterMismatch.born,
    sample: { stream_key: laterMismatch.key } });
  put(1, 400, { shared: ["different.invalid", name], born: changedCandidates.born,
    sample: { stream_key: changedCandidates.key } });
  const x = compare(slot(0, [good, gone, corrupt, unlinked, clash, ech, mismatch, wrongTuple, laterMismatch, changedCandidates]),
    slot(1));
  assert.equal(x.all.sharedDnsConfirmedBytes, 210);
  assert.equal(x.byTransport.tcp.sharedDnsConfirmedBytes, 210);
  assert.equal(x.byTrafficRoute.direct.sharedDnsConfirmedBytes, 210);
  assert.equal(x.all.dnsAgreementBytes, 0);
  assert.equal(x.all.candidateNamedBytes, 0);
});

test("missing, guarded and malformed baseline slots contribute no denominator", t => {
  const { put, compare } = fixture(t);
  put(1, 100);
  put(2, 101);
  put(3, 102, { pollOffset: -2 });
  put(3, 103, { pollOffset: 3 });
  put(4, 104);
  put(5, 105, { fact: { bytes_up: 999 } });
  const x = compare(slot(0), slot(1, [], { status: "skipped", reason: "memory" }),
    slot(3), slot(4, [], { status: "stopped", reason: "private_label" }), slot(5));
  assert.deepEqual(x.gaps, { reader_missing: 1, reader_skipped: 1, reader_stopped: 1,
    baseline_pending: 0, baseline_missing: 1, baseline_capped: 0, baseline_invalid: 2, baseline_irregular: 0,
    baseline_handoff: 0 });
  assert.deepEqual(x.readerReasons, { ok: 3, memory: 1, other: 1 });
  assert.doesNotMatch(JSON.stringify(x), /private_label/);
  assert.equal(x.completeSlots, 3);
  assert.equal(x.pairedSlots, 0);
  assert.equal(x.all.candidateNamedPct, null);
});

test("clipped and irregular observations stay outside the comparison", t => {
  const { put, compare } = fixture(t);
  for (let i = 0; i < 1200; i++) put(0, 1);
  put(1, 5, { pollOffset: -25 });
  put(2, 15, { pollOffset: 25 });
  const x = compare(slot(0), slot(1), slot(2));
  assert.equal(x.gaps.baseline_capped, 1);
  assert.equal(x.gaps.baseline_irregular, 1);
  assert.equal(x.pairedSlots, 1);
  assert.equal(x.all.bytes, 5);
  const verified = compare(slot(0, [], { handoff_facts: 1200, input_capped: 0, dropped_groups: 0 }));
  assert.equal(verified.pairedSlots, 1);
  assert.equal(verified.verifiedHandoffSlots, 1);
  assert.equal(verified.all.samples, 1200);
});

test("exact handoffs control pairing and absent handoffs remain diagnostic", t => {
  const { put, compare } = fixture(t);
  const exact = { handoff_facts: 1, input_capped: 0, dropped_groups: 0 };
  const slots = [exact, {}, { handoff_facts: 1 }, { ...exact, handoff_facts: 2 }, { ...exact, input_capped: 1 },
    { ...exact, dropped_groups: 1 }, { ...exact, handoff_facts: "1" }].map((handoff, i) =>
    slot(i, [put(i, 100)], handoff));
  const x = compare(...slots);
  assert.equal(x.pairedSlots, 2);
  assert.equal(x.verifiedHandoffSlots, 1);
  assert.equal(x.gaps.baseline_handoff, 5);
  assert.equal(x.slotCounts[0].handoffVerified, true);
  assert.equal(x.slotCounts[1].handoffVerified, false);
  assert.equal(x.all.candidateNamedBytes, 200);
});

test("strict input bounds and sanitized CLI errors", t => {
  const { put } = fixture(t);
  const r = put(0, 10);
  assert.equal(parseTcpShadow(journal(slot(0, [r], { peak_rss_kib: 12, iowait_pct: 3.5 }))).size, 1);
  for (const bad of [{ key: "short" }, { proof: "A".repeat(64) }, { host: "192.0.2.1" },
    { host: "domain.invalid\n" }, { host: "dömain.invalid" }, { born: start - 1 }, { at: r.born + 4 }]) {
    assert.throws(() => parseTcpShadow(journal(slot(0, [{ ...r, ...bad }]))), /Invalid TCP shadow input/);
  }
  assert.throws(() => parseTcpShadow(journal(slot(0), slot(0))));
  assert.throws(() => parseTcpShadow(journal(slot(0), slot(24))));
  assert.throws(() => parseTcpShadow(journal(slot(0, [r], { status: "skipped" }))));
  assert.throws(() => parseTcpShadow(journal(slot(0, Array(513).fill(r)))));
  const dir = mkdtempSync(join(tmpdir(), "tcp-shadow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "private.sqlite");
  const cli = fileURLToPath(new URL("../bin/tcp-shadow.mjs", import.meta.url));
  const { put: save } = fixture(t, dbPath);
  const current = Math.floor(Date.now() / 1000);
  const epoch = current - ((current - 60) % 300) - 600;
  const r2 = save((epoch - start) / 300, 10);
  const path = join(dir, "private.jsonl");
  writeFileSync(path, journal(slot(0, [r2], { epoch })), { mode: 0o600 });
  const run = journalPath => spawnSync(process.execPath,
    ["--disable-warning=ExperimentalWarning", cli, dbPath, journalPath], { encoding: "utf8" });
  const good = run(path);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).all.addedNamedBytes, 10);
  assert.equal(good.stderr, "");
  const alias = join(dir, "alias.jsonl");
  symlinkSync(path, alias);
  const symlink = run(alias);
  chmodSync(path, 0o640);
  for (const bad of [run(path + "private"), symlink, run(path)]) {
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.equal(bad.stderr, "TCP shadow comparison failed\n");
  }
});
