import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { snapshot, compare } from "../bin/name-trial.mjs";

const start = 1_800_000_060;
const iso = sec => new Date(sec * 1000).toISOString();
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("create table traffic_facts(fact_id primary key,event_ts_utc,bytes,evidence_json,collected_at,evidence_level)");
  const insert = db.prepare("insert into traffic_facts values(?,?,?,?,?,?)");
  function put(n, id, type, bytes, changes = {}) {
    const ts = iso(start + (n + 1) * 300);
    const dns = type === "dns", host = type === "host";
    const ip = "198.51.100.10", client = "192.0.2.10", name = "example.invalid";
    const s = { sample_id: id, ts, total_bytes: bytes, out_bytes: 0, in_bytes: bytes,
      status: "ok", source: "conntrack_event_delta", allocation_basis: "observed_delta",
      client_ip: client, remote_ip: ip, proto: "tcp", remote_port: 443, connections: 1,
      connection_start_utc: iso(start + n * 300 + 9), stream_key: "abcde01234567890",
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
