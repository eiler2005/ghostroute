import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readCoverageHistory } from "../lib/accounting/coverage-history.mjs";

const midnight = Date.parse("2026-03-16T00:00:00+03:00"); // Monday
const poll = 300_000;

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("create table traffic_facts(fact_id text primary key, event_ts_utc text, bytes integer, evidence_level text, evidence_json text)");
  const insert = db.prepare("insert into traffic_facts values(?, ?, ?, 'flow_sample', ?)");
  const add = (id, slot, bytes, edit = () => {}) => {
    const ts = new Date(midnight + slot * poll).toISOString();
    const sample = {
      sample_id: `s-${id}`, ts, source: "conntrack_connection_delta", status: "ok",
      client_ip: "192.0.2.1", remote_ip: "198.51.100.10", proto: "udp", remote_port: "5000",
      connections: 1, total_bytes: bytes, out_bytes: 0, in_bytes: bytes,
    };
    const fact = {
      fact_id: String(id), sample_id: sample.sample_id, event_ts_utc: ts,
      client_ip: sample.client_ip, client_key: "fixture", channel: "Home Wi-Fi/LAN",
      protocol: sample.proto, destination_port: sample.remote_port, connections: 1,
      bytes, bytes_up: 0, bytes_down: bytes, direct_bytes: bytes, via_vps_bytes: 0, unknown_bytes: 0,
      route: "Direct", traffic_class: "client", measurement_role: "detail", byte_confidence: "observed",
      evidence_level: "flow_sample", allocation_basis: "observed_delta", sources: ["traffic-evidence", sample.source],
      destination: sample.remote_ip, destination_ip: sample.remote_ip, destination_kind: "ip",
      destination_confidence: "ip_only", dns_status: "no_match", dns_link_confidence: "no_dns_match",
    };
    edit(fact, sample);
    fact.evidence_json = JSON.stringify({ sample });
    insert.run(String(id), ts, bytes, JSON.stringify(fact));
  };
  return { add, history: slot => readCoverageHistory(db, midnight + slot * poll) };
}

test("missing polls, measured zero and an unnamed UDP interval stay distinct", t => {
  const { add, history } = fixture(t);
  const empty = history(1).daily.at(-1);
  assert.equal(empty.status, "no_samples");
  assert.equal(empty.identifiedPct, null);
  add("zero", 0, 0);
  assert.equal(history(1).daily.at(-1).status, "zero");
  add("udp", 2, 2 ** 33);
  const today = history(3).daily.at(-1);
  assert.equal(today.status, "partial");
  assert.equal(today.observedSlots, 2);
  assert.equal(today.missingSlots, 1);
  assert.equal(today.flowBytes, 2 ** 33);
  assert.equal(today.identifiedPct, 0);
  assert.equal(today.appsOfAllPct, 0);
  assert.equal(today.appsOfNamedPct, null);
});

test("rollover uses Moscow event time and excludes a future observation", t => {
  const { add, history } = fixture(t);
  add("future", 2, 500);
  add("monday", 0, 200);
  add("sunday", -1, 100);
  const report = history(1);
  assert.deepEqual(report.weekly.map(w => w.flowBytes), [100, 200]);
  assert.deepEqual(report.daily.slice(-2).map(d => d.flowBytes), [100, 200]);
  assert.equal(report.weekly[1].start, "2026-03-16");
});

test("mismatched proof, quantity, identity or time cannot fill a missing poll", t => {
  const { add, history } = fixture(t);
  add("identity", 0, 80, (f, s) => { s.sample_id = "other"; });
  add("total", 1, 50, (f, s) => { s.total_bytes++; });
  add("confidence", 2, 60, f => { f.byte_confidence = "estimated"; });
  add("time", 3, 70, f => { f.event_ts_utc = new Date(midnight).toISOString(); });
  add("ok", 4, 90);
  const today = history(5).daily.at(-1);
  assert.equal(today.excludedRows, 4);
  assert.equal(today.missingSlots, 4);
  assert.equal(today.flowBytes, 90);
  assert.equal(today.samples, 1);
});

test("the 512-row batch boundary cannot drop bytes or count another polling interval", t => {
  const { add, history } = fixture(t);
  for (let n = 1; n <= 513; n++) add(n, 0, n);
  const today = history(1).daily.at(-1);
  assert.equal(today.samples, 513);
  assert.equal(today.observedSlots, 1);
  assert.equal(today.flowBytes, 513 * 514 / 2);
  assert.equal(today.missingSlots, 0);
});

test("complete closed day keeps all 288 distinct polling slots after the next day starts", t => {
  const { add, history } = fixture(t);
  for (let n = 0; n < 288; n++) add(n, n, 10);
  const [closed, current] = history(288).daily.slice(-2);
  assert.equal(closed.observedSlots, 288);
  assert.equal(closed.missingSlots, 0);
  assert.equal(closed.current, false);
  assert.equal(closed.flowBytes, 2880);
  assert.equal(current.samples, 0);
  assert.equal(current.current, true);
});
