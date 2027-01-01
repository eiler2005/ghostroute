import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { snapshot, compare, snapshotV2, compareV2, contextV2 } from "../bin/name-trial.mjs";

const start = 1_800_000_060;
const iso = sec => new Date(sec * 1000).toISOString();
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("create table traffic_facts(fact_id primary key,event_ts_utc,bytes,evidence_json,collected_at,evidence_level)");
  const insert = db.prepare(`insert into traffic_facts(fact_id,event_ts_utc,bytes,evidence_json,collected_at,evidence_level)
    values(?,?,?,?,?,?)`);
  function put(n, id, type, bytes, changes = {}) {
    const ts = iso(start + (n + 1) * 300);
    const dns = type === "dns", host = type === "host";
    const ip = "198.51.100.10", client = "192.0.2.10", name = "example.invalid";
    const s = { sample_id: id, ts, total_bytes: bytes, out_bytes: 0, in_bytes: bytes,
      status: "ok", source: "conntrack_event_delta", allocation_basis: "observed_delta",
      client_ip: client, remote_ip: ip, proto: "tcp", remote_port: 443, connections: 1,
      connection_start_utc: iso(start + n * 300 + 9), stream_key: "cafe7a66eafb093d",
      ...(host ? { name_source: "flow_host", connection_name: name, name_observed_utc: iso(start+n*300+10) } : {}),
      ...changes };
    const f = { fact_id: id, sample_id: id, traffic_class: "client", event_ts_utc: ts,
      evidence_level: "flow_sample", accounting_status: "ok", sources: ["traffic-evidence", s.source],
      allocation_basis: s.allocation_basis, byte_confidence: "observed", client_key: client, client_ip: client,
      destination_ip: ip, destination_port: 443, protocol: "tcp", connections: 1,
      bytes, bytes_up: 0, bytes_down: bytes, via_vps_bytes: 0, direct_bytes: bytes, unknown_bytes: 0,
      route: "Direct", evidence_json: JSON.stringify({ sample: s }), dns_status: dns ? "exact" : "no_match",
      destination_kind: host || dns ? "domain" : "ip", destination: host || dns ? name : ip,
      ...(host ? { connection_host: name, destination_confidence: "connection_host" } : {}),
      ...(dns ? { dns_qname: name, dns_link_confidence: "high" } : {}) };
    insert.run(id, ts, bytes, JSON.stringify(f), ts, f.evidence_level);
  }
  return { db, put };
}
const handoff = (n=1) => ({ facts:n, input_capped:0, dropped_groups:0 });
const done = (slots,n=1) => ({phase:"finished",first_epoch:start,slots,final_handoff:handoff(n)});
const journal = modes => modes.map((mode, i) => ({ epoch: start + i * 300, planned_mode: mode,
  outcome: "complete", min_ram_kib: 250000-i, peak_rss_kib: 10000+i, handoff:handoff() }));

test("read-only trial aligns the following poll and excludes carry-over from the opened cohort", t => {
  const { db, put } = fixture(t);
  put(0, "a", "dns", 40);
  put(1, "b", "host", 30);
  put(2, "c", "dns", 20);
  put(2, "d", "host", 30);
  put(2, "e", "unknown", 50, {connection_start_utc: iso(start - 1)});
  put(3, "f", "unknown", 900);
  db.exec("pragma query_only=ON");
  const part = snapshot(db, start, 3);
  assert.doesNotMatch(JSON.stringify(part), /example|198\.51|192\.0|sample_id|fact_id/);
  const x = compare(journal(["both","both","both"]), [part], done(3,3));
  assert.equal(x.diagnosticOnly, true);
  assert.equal(x.minRamKiB, 249998);
  assert.equal(x.maxRssKiB, 10002);
  const a = x.modes.both;
  assert.equal(a.warmup, 2);
  assert.equal(a.used, 1);
  assert.equal(a.all.bytes, 100);
  assert.equal(a.all.namedPct, 50);
  assert.equal(a.all.dnsPct, 20);
  assert.equal(a.all.hostSharePct, 30);
  assert.equal(a.opened.bytes, 50);
  assert.equal(a.opened.namedPct, 100);
  assert.equal(a.all.udpNamedPct, null);
  assert.equal(x.modes.baseline.all.namedPct, null);
});

test("phase changes and guard pauses reset warmup, volumes are summed before percentages", t => {
  const { db, put } = fixture(t);
  const log = journal(["both","both","both","dns","dns","dns","dns","dns","dns","dns"]);
  for (let n=0;n<10;n++) put(n, String(n), n===9?"unknown":"dns", n===9?90:10);
  log[5].outcome = "skipped";
  const x = compare(log, [snapshot(db,start,6),snapshot(db,start+6*300,4)], done(10));
  assert.equal(x.modes.both.used,1);
  assert.equal(x.modes.dns.warmup,4);
  assert.equal(x.modes.dns.interrupted,1);
  assert.equal(x.modes.dns.used,2);
  assert.equal(x.modes.dns.all.namedPct,10);
});

test("require the next transfer receipt and reject partial, clipped and contaminated baselines", t => {
  const { db, put } = fixture(t);
  for (let i=0;i<5;i++) put(i,String(i),i===4?"host":"dns",10);
  const log = journal(Array(5).fill("baseline"));
  log[1].handoff = handoff(4);
  log[2].handoff.dropped_groups=1;
  log[3].handoff.input_capped=1;
  log[4].handoff=null;
  const m=compare(log,[snapshot(db,start,5)],done(5)).modes.baseline;
  assert.equal(m.rejected,5);
  assert.equal(m.used,0);
});

test("lost, misaligned, conflicting and unsupported observations cannot score", t => {
  const { db, put } = fixture(t);
  put(1,"a","host",40,{stream_key:""});
  put(2,"b","dns",45,{out_bytes:55});
  put(3,"c","dns",5);
  put(3,"d","dns",10,{sample_id:"c"});
  const part=snapshot(db,start,4);
  const log=journal(Array(4).fill("hosts"));
  const x=compare(log,[part]).modes.hosts;
  assert.equal(x.missing,1);
  assert.equal(x.rejected,3);
  assert.equal(x.used,0);
  assert.throws(()=>compare(log,[part,part]));
  assert.throws(()=>compare([...log, ...log],[part]));
  assert.throws(()=>snapshot(db,start+60,1));
  assert.throws(()=>snapshot(db,start,241));
  assert.throws(()=>compare([{...log[0],planned_mode:"other"}],[part]));
});

function v2Fixture(t) {
  const { db, put } = fixture(t);
  db.exec(`alter table traffic_facts add column snapshot_id integer default 3;
    create table traffic_dns_links(id,client_ip,client_key,destination_ip,snapshot_id,collected_at,evidence_json)`);
  // The SQL key is the resolved device alias and the full source link
  // carries the original client key plus the nested raw answer.
  function dnsProof(id, snapshotId = 3, mutate = _ => {}) {
    const row = db.prepare("select * from traffic_facts where fact_id=?").get(id);
    const fact = JSON.parse(row.evidence_json);
    const sample = JSON.parse(fact.evidence_json).sample;
    fact.dns_link_id = "link-" + id;
    const answer = { id: "answer", ts: iso(Date.parse(sample.connection_start_utc) / 1000 - 1),
      qtype: "A", status: "ok", event_type: "answer", ts_source: "source_seconds",
      domain: fact.destination, client_ip: fact.client_ip, answer_ip: fact.destination_ip };
    mutate(answer);
    const link = { id: fact.dns_link_id, client_ip: fact.client_ip, client_key: fact.client_key,
      domain: fact.destination, destination_ip: fact.destination_ip, destination_port: 443,
      protocol: fact.protocol, link_type: "exact_client_ip", confidence: "high", dns_answer_ip: fact.destination_ip,
      dns_event_ts_utc: answer.ts, flow_event_ts_utc: fact.event_ts_utc,
      evidence_json: JSON.stringify({ sample_id: fact.sample_id, dns_query: answer }) };
    db.prepare("update traffic_facts set evidence_json=? where fact_id=?").run(JSON.stringify(fact), id);
    db.prepare("insert into traffic_dns_links values(?,?,?,?,?,?,?)")
      .run(link.id, fact.client_ip, "device-alias", fact.destination_ip, snapshotId, fact.event_ts_utc, JSON.stringify(link));
  }
  function udpPolicy(id, conflict = false) {
    const fact = JSON.parse(db.prepare("select evidence_json from traffic_facts where fact_id=?").get(id).evidence_json);
    const evidence = JSON.parse(fact.evidence_json);
    const source = { route_source: "ipset", route_basis: "selected_full_vps", matched_ipset: "GR_A_FULL_VPS" };
    Object.assign(evidence.sample, source, { proto: "udp" });
    Object.assign(fact, source, { protocol: "udp", route: "VPS", via_vps_bytes: fact.bytes, direct_bytes: 0 });
    if (conflict) evidence.sample.route_basis = "default_direct";
    fact.evidence_json = JSON.stringify(evidence);
    db.prepare("update traffic_facts set evidence_json=? where fact_id=?").run(JSON.stringify(fact), id);
  }
  return { db, put, dnsProof, udpPolicy };
}

test("v2 snapshot joins nested DNS proof despite the ledger alias and replay snapshot", t => {
  const { db, put, dnsProof, udpPolicy } = v2Fixture(t);
  put(0, "a", "dns", 40);
  dnsProof("a", 1);
  put(0, "b", "dns", 30);
  dnsProof("b", 3, answer => { answer.client_ip = "192.0.2.99"; });
  put(0, "c", "host", 20);
  udpPolicy("c");
  put(0, "next-window", "unknown", 10, { connection_start_utc: iso(start + 300) });
  put(1, "conflict", "host", 10);
  udpPolicy("conflict", true);
  db.exec("pragma query_only=ON");
  const part = snapshotV2(db, start, 2, start + 630);
  assert.doesNotMatch(JSON.stringify(part), /example|198\.51|192\.0|sample_id|fact_id|device-alias/);
  const [first, second] = part.polls;
  assert.equal(first.unverifiedDnsRows, 1);
  assert.equal(first.all.bytes, 100);
  assert.equal(first.all.dns, 40);
  assert.equal(first.opened.bytes, 90);
  assert.equal(first.opened.host, 20);
  assert.equal(first.selectedUdpOpened.bytes, 20);
  assert.equal(first.selectedUdpOpened.host, 20);
  assert.equal(second.selectedUdpAll, null);
  assert.equal(second.ineligibleOpenedHostRows, 1);
  assert.equal(contextV2("unconfirmed", [part]).score.all.bytes, 110);
  assert.throws(() => snapshotV2(db, start, 2, start + 600));
});

const v2Counts = (bytes, dns, host, apps) => ({ bytes, dns, host, named: dns + host, apps,
  tcp: 0, tcpNamed: 0, udp: bytes, udpNamed: dns + host });

function duration(kind, offset = 0) {
  const first = start + offset;
  const plan = kind === "abba" ? [...Array(6).fill("dns"), ...Array(12).fill("hosts"), ...Array(6).fill("dns")] :
    Array(kind === "admission" ? 12 : 9).fill(kind === "validate-hosts" ? "hosts" : "dns");
  const log = journal(plan).map((row, i) => ({
    ...row, epoch: first + i * 300, pre_python_ram_kib: 205000, admission: { ram_kib: 206000, load: 1, iowait_pct: 1 },
    post_run_ram_kib: 249000, start_s: 9, stop_s: 293, packets: 15, source_rows: 5, kernel_drops: 0,
    loss_reason: null, eligible_dns_rows: row.planned_mode === "dns" ? 3 : null,
  }));
  const end = first + plan.length * 300;
  const status = { ...done(plan.length), kind, first_epoch: first, end_epoch: end };
  const polls = log.map(row => {
    const bytes = 5 * 1024 * 1024, hosts = row.planned_mode === "hosts";
    const all = v2Counts(bytes, hosts ? 0 : bytes / 2, hosts ? bytes : 0, bytes / 2);
    return { epoch: row.epoch, observedAt: row.epoch + 300, samples: 1, excluded: 0,
      all, opened: all, selectedUdpAll: all, selectedUdpOpened: all,
      up: 1, down: bytes - 1, unverifiedDnsRows: 0, ineligibleOpenedHostRows: 0 };
  });
  return { log, status, part: { diagnosticOnly: true, version: 2, start: first, slots: plan.length,
    capturedAt: end + 60, polls } };
}

test("v2 uses fixed washouts and the full timeline, never chooses a remainder after a skip", () => {
  const { log, status, part } = duration("abba");
  const result = () => compareV2(log, [part], status);
  const complete = result();
  assert.equal(complete.comparisonReady, true);
  assert.equal(complete.selectedUdpComparisonReady, true);
  assert.deepEqual(complete.slots.flatMap((slot, i) => slot.transition ? [i] : []), [0, 1, 6, 7, 18, 19]);
  assert.equal(complete.modes.dns.scored, 8);
  assert.equal(complete.modes.hosts.scored, 10);
  assert.deepEqual(complete.blocks.map(block => [block.mode, block.score.slots]),
    [["dns", 4], ["hosts", 4], ["hosts", 6], ["dns", 4]]);
  assert.equal(complete.modes.dns.score.opened.namedPct, 50);
  assert.equal(complete.modes.hosts.score.selectedUdpOpened.hostSharePct, 100);
  assert.equal(complete.diagnostics.eligibleDnsRows, 36);
  assert.equal(complete.slots[0].resources.admissionKiB, 206000);
  assert.equal(complete.slots[6].capture.eligibleDnsRows, null);
  log[6].outcome = "skipped";
  log[6].reason = "memory_below_100_mib";
  log[6].kernel_drops = null;
  assert.equal(result().skipReasons.memory_below_100_mib, 1);
  assert.equal(result().diagnostics.unknownDropSlots, 1);
  assert.equal(result().comparisonReady, false);
  assert.equal(result().selectedUdpComparisonReady, false);
  assert.equal(result().modes.hosts.score, null);
  assert.equal(result().modes.dns.score, null);
  assert.throws(() => compareV2(log, [part, part], status));
});

test("v2 distinguishes overall starts from a usable selected UDP comparison", () => {
  const { log, status, part } = duration("abba");
  const compare = () => compareV2(log, [part], status);
  const validation = duration("validate-hosts", 25 * 300);
  const control = prior => compareV2(validation.log, [validation.part], validation.status, prior).validation;
  const full = compare();
  assert.equal(control(full).status, "below_minimum");
  assert.equal(control({ ...full, complete: false }).status, "insufficient");
  for (const host of [-1, "1", 0.5, Number.MAX_SAFE_INTEGER]) {
    const broken = structuredClone(full);
    broken.modes.hosts.score.selectedUdpOpened.host = host;
    assert.equal(control(broken).status, "insufficient");
  }
  for (const empty of [null, v2Counts(0, 0, 0, 0)]) {
    for (const p of part.polls.slice(2, 6)) p.selectedUdpOpened = empty;
    const thin = compare();
    assert.equal(thin.complete, true);
    assert.equal(thin.comparisonReady, true);
    assert.equal(thin.selectedUdpComparisonReady, false);
    assert.equal(control(thin).status, "insufficient");
  }
  assert.equal(control({ ...full, selectedUdpComparisonReady: undefined }).status, "insufficient");
  for (const poll of validation.part.polls) {
    const all = v2Counts(poll.all.bytes, poll.all.bytes, 0, poll.all.bytes);
    Object.assign(poll, { all, opened: all, selectedUdpAll: null, selectedUdpOpened: null });
  }
  assert.equal(control(full).reason, "missing_selected_udp_evidence");
  for (const poll of validation.part.polls) {
    poll.selectedUdpAll = poll.selectedUdpOpened = poll.opened;
  }
  assert.equal(control(full).reason, "missing_selected_udp_evidence");
});

test("v2 requires a following handoff, unclipped counts, fresh poll times and no host contamination", () => {
  const { log, status, part } = duration("abba");
  delete log[1].handoff;
  part.polls[1].samples = 1200;
  part.polls[2].observedAt -= 31;
  part.polls[3].ineligibleOpenedHostRows++;
  log[4].peak_rss_kib = 32769;
  status.final_handoff.input_capped = 1;
  const result = compareV2(log.slice(0, -2).concat(log.at(-1)), [part], status);
  assert.equal(result.complete, false);
  assert.equal(result.pollIssues.handoff_mismatch, 3);
  assert.equal(result.pollIssues.poll_clipped_or_invalid, 1);
  assert.equal(result.pollIssues.poll_stale, 1);
  assert.equal(result.pollIssues.host_contamination, 1);
  assert.equal(result.skipReasons.router_receipt_missing, 1);
  assert.equal(result.skipReasons.reader_receipt_invalid, 1);
});

test("v2 rejects irregular adjacent observations even inside their individual 30-second windows", () => {
  const { log, status, part } = duration("abba");
  part.polls[0].observedAt += 30;
  part.polls[1].observedAt -= 30;
  const result = compareV2(log, [part], status);
  assert.equal(result.pollIssues.poll_spacing, 1);
  assert.equal(result.comparisonReady, false);
});

test("v2 keeps lower post-import admission guarded and validates exactly nine fresh, uninterrupted slots", () => {
  const admission = duration("admission");
  admission.log[0].admission.ram_kib = 184320;
  assert.equal(compareV2(admission.log, [admission.part], admission.status).complete, true);
  admission.log[0].pre_python_ram_kib = 204799;
  assert.equal(compareV2(admission.log, [admission.part], admission.status).complete, false);
  const abba = duration("abba");
  const prior = compareV2(abba.log, [abba.part], abba.status);
  const { log, status, part } = duration("validate-dns", 25 * 300);
  const run = reference => compareV2(log, [part], status, reference);
  assert.equal(run().validation.status, "insufficient");
  assert.equal(run({ ...prior, latestCaptureEpoch: status.first_epoch + 1 }).validation.status, "insufficient");
  assert.equal(run(prior).validation.status, "pass");
  assert.equal(run(prior).modes.dns.scored, 9);
  assert.equal(run(prior).validation.destinationsTargetMet, false);
  assert.equal(run(prior).validation.dnsTargetMet, false);
  part.polls[0].all.apps = part.polls[0].opened.apps = part.polls[0].selectedUdpAll.apps = part.polls[0].selectedUdpOpened.apps = 0;
  for (const poll of part.polls.slice(1, 3)) poll.all.apps = 0;
  assert.equal(run(prior).validation.status, "below_minimum");
  log[2].outcome = "skipped";
  log[2].reason = "iowait";
  assert.equal(run(prior).validation.status, "insufficient");
});

test("v2 validation compares exact bytes at 45% near MAX_SAFE_INTEGER", () => {
  const abba = duration("abba");
  const prior = compareV2(abba.log, [abba.part], abba.status);
  const { log, status, part } = duration("validate-dns", 25 * 300);
  for (const delta of [-1, 0, 1]) {
    part.polls.forEach((poll, i) => {
      const bytes = 1_000_000_000_000_000;
      const named = 450_000_000_000_000 + (i === 8 ? delta : 0);
      const all = v2Counts(bytes, named, 0, named);
      Object.assign(poll, { all, opened: all, selectedUdpAll: all, selectedUdpOpened: all, down: bytes - 1 });
    });
    const { validation } = compareV2(log, [part], status, prior);
    assert.equal(validation.minimumPct, 45);
    assert.equal(validation.status, delta < 0 ? "below_minimum" : "pass");
  }
});

function contextPart(first = start, slots = 1) {
  const polls = Array.from({ length: slots }, (_, i) => {
    const epoch = first + i * 300, all = v2Counts(100, 100, 0, 100);
    return { epoch, observedAt: epoch + 300, samples: 1, excluded: 0,
      all, opened: all, selectedUdpAll: all, selectedUdpOpened: all,
      up: 20, down: 80, unverifiedDnsRows: 0, ineligibleOpenedHostRows: 0 };
  });
  return { diagnosticOnly: true, version: 2, start: first, slots, capturedAt: first + slots * 300 + 30, polls };
}

test("context-v2 CLI preserves the operator label and weights the whole period by bytes", t => {
  const dir = mkdtempSync(join(tmpdir(), "name-trial-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = contextPart(), second = contextPart(start + 300);
  const light = v2Counts(1_000_000, 1_000_000, 0, 1_000_000);
  Object.assign(first.polls[0], { all: light, selectedUdpAll: light, down: 999_980 });
  const heavy = v2Counts(9_000_000, 0, 0, 0);
  Object.assign(second.polls[0], { all: heavy, opened: v2Counts(10, 0, 0, 0),
    selectedUdpAll: heavy, selectedUdpOpened: null, up: 3_000_000, down: 6_000_000 });
  first.polls[0].privateEvidence = "example.invalid";
  const files = [first, second].map((part, i) => {
    const file = join(dir, `part-${i}.json`);
    writeFileSync(file, JSON.stringify(part));
    return file;
  });
  const cli = fileURLToPath(new URL("../bin/name-trial.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [cli, "context-v2", "quiet", ...files], { encoding: "utf8" });
  const { score, ...metadata } = JSON.parse(output);
  assert.deepEqual(metadata, { diagnosticOnly: true, version: 2, context: "quiet", startEpoch: start,
    endEpoch: start + 600, slots: 2, pollIssues: {} });
  assert.doesNotMatch(output, /example\.invalid|privateEvidence|validation|winner|handoff/);
  assert.equal(score.all.bytes, 10_000_000);
  assert.equal(score.all.namedPct, 10);
  assert.equal(score.opened.namedPct, 90.91);
  assert.equal(score.selectedUdpAll.namedPct, 10);
  assert.equal(score.selectedUdpOpened, null);
  assert.equal(score.up + score.down, score.all.bytes);
  assert.equal(contextV2("in-use", [first, second]).context, "in-use");
  assert.equal(contextV2("unconfirmed", [first, second]).context, "unconfirmed");

  for (const args of [["auto", ...files], ["quiet"], ["quiet", ...files.toReversed()]]) {
    const invalid = spawnSync(process.execPath, [cli, "context-v2", ...args], { encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
  }
});

test("context-v2 suppresses the entire score for incomplete observations", () => {
  const first = contextPart(), second = contextPart(start + 300, 6);
  first.polls[0].observedAt += 30;
  second.polls[0].observedAt -= 30;
  second.polls[1].observedAt -= 31;
  second.polls[2].samples = 1200;
  second.polls[2].all = v2Counts(1500, 100, 0, 100);
  second.polls[2].down = 1480;
  second.polls[3].excluded = 1;
  const empty = { observedAt: null, samples: 0, all: v2Counts(0, 0, 0, 0), opened: v2Counts(0, 0, 0, 0),
    selectedUdpAll: null, selectedUdpOpened: null, up: 0, down: 0 };
  Object.assign(second.polls[4], empty);
  Object.assign(second.polls[5], empty, { excluded: 1 });
  const result = contextV2("quiet", [first, second]);
  assert.equal(result.score, null);
  assert.deepEqual(result.pollIssues, { poll_spacing: 1, poll_stale: 1, poll_clipped_or_invalid: 3, poll_missing: 1 });
});

test("context-v2 rejects noncontiguous, malformed and oversized snapshot windows", () => {
  const valid = contextPart();
  for (const parts of [[], [valid, valid], [valid, contextPart(start + 600)],
    [contextPart(start + 1)], [contextPart(start, 0)], [contextPart(start, 25)]]) {
    assert.throws(() => contextV2("quiet", parts), /Invalid trial input/);
  }
  for (const change of [
    part => { part.version = 1; },
    part => { part.polls.pop(); },
    part => { part.polls.reverse(); },
    part => { part.capturedAt = start + 600; },
    part => { part.capturedAt = start + 86401; },
    part => { part.polls[0].observedAt = "1800000360"; },
    part => { part.polls[0].down++; },
    part => { part.polls[0].selectedUdpAll = v2Counts(200, 0, 0, 0); },
    part => { part.polls[0].opened = v2Counts(101, 100, 0, 100); },
  ]) {
    const part = contextPart(start, 2);
    change(part);
    assert.throws(() => contextV2("quiet", [part]), /Invalid trial input/);
  }
  const day = Array.from({ length: 12 }, (_, i) => contextPart(start + i * 24 * 300, 24));
  assert.equal(contextV2("unconfirmed", day).slots, 288);
  assert.throws(() => contextV2("quiet", [...day, contextPart(start + 86400)]), /Invalid trial input/);
});

test("VPS capture wrapper validates and publishes both stdin snapshot formats", t => {
  const dir = mkdtempSync(join(tmpdir(), "name-trial-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "fixture.db"), db = new DatabaseSync(dbPath);
  db.exec(`create table traffic_facts(fact_id,event_ts_utc,bytes,evidence_json,collected_at,evidence_level,snapshot_id);
    create table traffic_dns_links(id,client_ip,destination_ip,snapshot_id,collected_at,evidence_json)`);
  db.close();
  for (const [source, name] of [
    ["../vps/name-trial-capture.sh", "name-trial-capture.sh"], ["../bin/name-trial.mjs", "name-trial.mjs"],
  ]) copyFileSync(new URL(source, import.meta.url), join(dir, name));
  // Only the shared runtime files are available when the CLI runs from stdin.
  const lib = join(dir, "lib");
  mkdirSync(lib);
  for (const name of ["app-family", "classification", "traffic-coverage", "traffic-transfers", "traffic-name-evidence", "network-catalog"]) {
    copyFileSync(new URL(`../lib/${name}.mjs`, import.meta.url), join(lib, name + ".mjs"));
  }
  writeFileSync(join(dir, "docker"), `#!/bin/sh
set -eu
[ "$1 $2 $3 $4 $5 $6" = 'exec -i -w /traffic-intelligence/lib ghostroute-console node' ]
shift 6
[ "$5" = /data/ghostroute.db ]
cd "$TRIAL_TEST_LIB"
exec "$TRIAL_TEST_NODE" "$1" "$2" "$3" "$4" "$TRIAL_TEST_DB" "$6" "$7"
`, { mode: 0o700 });
  const epoch = Math.floor((Date.now() / 1000 - 60) / 300) * 300 + 60 - 600;
  const run = (options, prefix) => {
    execFileSync("sh", [join(dir, "name-trial-capture.sh"), ...options, String(epoch), "1"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TRIAL_TEST_DB: dbPath,
        TRIAL_TEST_NODE: process.execPath, TRIAL_TEST_LIB: lib },
      timeout: 5000,
    });
    return JSON.parse(readFileSync(join(dir, `${prefix}-${epoch}.json`), "utf8"));
  };
  assert.equal(run([], "polls").polls[0].epoch, epoch);
  const v2 = run(["--v2"], "polls-v2");
  assert.equal(v2.version, 2);
  assert.equal(v2.polls[0].epoch, epoch);
});
