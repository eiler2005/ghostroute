import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { previousDayFlows } from "../lib/accounting/previous-day.mjs";
import { lateReleasePolls } from "../lib/traffic-details.mjs";

const midnight = "2026-05-31T21:00:00.000Z";
const collected = "2026-05-31T21:20:00.000Z";
const at = "2026-05-31T20:56:00.000Z";

function row(id, ts = at) {
  const sample = {
    sample_id: id, ts, client_ip: "192.0.2.1", remote_ip: "192.0.2.2", remote_port: "443",
    interval_start_utc: "2026-05-31T20:51:00.000Z",
    proto: "tcp", status: "ok", source: "conntrack_connection_delta", allocation_basis: "observed_delta",
    total_bytes: 12, out_bytes: 2, in_bytes: 10, connections: 1,
  };
  return {
    fact_id: "f" + id, sample_id: id, evidence_level: "flow_sample", accounting_status: "ok",
    channel: "Home Wi-Fi/LAN", measurement_kind: "flow_sample", measurement_role: "volume", destination_kind: "ip",
    event_ts: ts, event_ts_utc: ts, client_key: sample.client_ip, client_ip: sample.client_ip,
    destination_ip: sample.remote_ip, destination_port: sample.remote_port, protocol: "tcp",
    destination: sample.remote_ip,
    sources: ["traffic-evidence", sample.source], allocation_basis: "observed_delta", connections: 1,
    bytes: 12, bytes_up: 2, bytes_down: 10, via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: 12,
    byte_confidence: "observed", route: "Unknown", evidence_json: JSON.stringify({ sample }),
  };
}

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("create table traffic_facts(fact_id text primary key, event_ts_utc text, collected_at text, evidence_level text)");
  const payload = {
    schema_version: 3, source: { period: "today", source_report: "traffic-evidence" },
    window: { start_ts_utc: midnight }, traffic_facts: [row("new", midnight)],
    previous_day: {
      start_ts_utc: "2026-05-31T20:00:00.000Z", traffic_facts: [row("a"), row("b")],
      flow_poll_counts: [{ ts: at, facts: 2 }], dns_links: [],
    },
  };
  return { db, payload, read: (now = collected) => previousDayFlows(db, now, payload) };
}

test("the midnight catch-up accepts a missing, complete poll once, excluding counter ownership", t => {
  const { db, read, payload } = fixture(t);
  const insert = db.prepare("insert into traffic_facts values (?, ?, ?, ?)");
  insert.run("counter", at, collected, "counter");
  assert.deepEqual(read(), payload.previous_day.traffic_facts);
  insert.run("fa", at, collected, "flow_sample");
  assert.deepEqual(read(), []);
  db.exec("delete from traffic_facts");
  insert.run("fb", midnight, collected, "flow_sample");
  assert.deepEqual(read(), []);
});

test("the private release history can recover a verified missing poll without SQLite or current-day bytes", t => {
  const { payload } = fixture(t);
  payload.generated_at = collected;
  const [poll] = lateReleasePolls(payload);
  assert.equal(poll.time, Date.parse(at));
  assert.equal(poll.flowBytes, 24);
  assert.equal(poll.uploadBytes, 4);
  assert.equal(poll.late, true);
  assert.equal(poll.verified, true);
  payload.previous_day.traffic_facts.pop();
  assert.deepEqual(lateReleasePolls(payload), []);
});

test("catch-up cannot move a fact across a day, configured origin or import hour", t => {
  const { read, payload } = fixture(t);
  assert.equal(read(midnight).length, 2);
  assert.equal(read("2026-05-31T21:59:59.999Z").length, 2);
  assert.deepEqual(read("2026-05-31T22:00:00.000Z"), []);
  assert.deepEqual(read(at), []);
  payload.previous_day.start_ts_utc = "2026-05-31T20:52:00.000Z";
  assert.deepEqual(read(), []);
  payload.previous_day.start_ts_utc = "2026-05-31T20:57:00.000Z";
  assert.deepEqual(read(), []);
  payload.previous_day.start_ts_utc = "2026-05-31T19:59:59.999Z";
  assert.deepEqual(read(), []);
  payload.previous_day.start_ts_utc = at;
  payload.previous_day.traffic_facts = [row("a", midnight), row("b", midnight)];
  payload.previous_day.flow_poll_counts = [{ ts: midnight, facts: 2 }];
  assert.deepEqual(read(), []);
});

test("a missing or inconsistent receipt, identity, proof or direction excludes the whole group", t => {
  const { read, payload } = fixture(t);
  const initial = payload.previous_day;
  for (const corrupt of [
    p => p.traffic_facts.pop(),
    p => p.traffic_facts.push({ ...row("c"), bytes: 42 }),
    p => p.traffic_facts[1].event_ts = midnight,
    p => p.flow_poll_counts.pop(),
    p => p.flow_poll_counts.push({ ts: at, facts: 1 }),
    p => p.traffic_facts[1].bytes_down++,
    p => p.traffic_facts[1].evidence_json = p.traffic_facts[1].evidence_json.replace("20:51:", "20:52:"),
    p => p.traffic_facts[1].evidence_json = "{",
    p => p.traffic_facts[1].evidence_level = "counter",
    p => p.traffic_facts[1].destination_kind = "unattributed_counter",
    p => p.traffic_facts[1].accounting_bucket = true,
    p => p.traffic_facts[1].dns_link_id = "unrelated",
    p => p.traffic_facts[1].destination = "another.example.invalid",
    p => p.traffic_facts[1].channel = "Other",
    p => p.traffic_facts[1].measurement_role = "detail",
    p => p.traffic_facts[1].sample_id = "other",
    p => p.traffic_facts[1].fact_id = "fa",
    p => p.traffic_facts[1] = row("a"),
    p => p.traffic_facts[1].fact_id = "fnew",
  ]) {
    payload.previous_day = structuredClone(initial);
    corrupt(payload.previous_day);
    assert.deepEqual(read(), [], String(corrupt));
  }
  payload.previous_day = initial;
  payload.source.period = "week";
  assert.deepEqual(read(), []);
});

test("a previous-day name belongs to one witnessed stream", t => {
  const { read, payload } = fixture(t);
  const fact = payload.previous_day.traffic_facts[1];
  const name = "prior.example.invalid";
  Object.assign(fact, { destination_kind: "domain", destination: name, connection_host: name,
    destination_confidence: "connection_host", dns_status: "no_match" });
  const proof = JSON.parse(fact.evidence_json);
  Object.assign(proof.sample, { name_source: "flow_host", connection_name: name, stream_key: "abcdef0123456789",
    connection_start_utc: "2026-05-31T20:55:21.000Z", name_observed_utc: "2026-05-31T20:55:23.000Z" });
  fact.evidence_json = JSON.stringify(proof);
  assert.equal(read().length, 2);
  proof.sample.name_observed_utc = "2026-05-31T20:55:25.000Z";
  fact.evidence_json = JSON.stringify(proof);
  assert.deepEqual(read(), []);
  const ip = payload.previous_day.traffic_facts[0];
  ip.dns_link_id = "another";
  payload.previous_day.dns_links.push({ id: "another", domain: "other.example.invalid" });
  payload.previous_day.traffic_facts[1] = row("b");
  assert.deepEqual(read(), []);
});
