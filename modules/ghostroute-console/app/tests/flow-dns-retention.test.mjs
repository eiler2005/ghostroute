import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema, insertNormalizedSnapshot, rebuildPreparedWindows } from "../scripts/lib/normalize.mjs";

const sample = {
  fact_id: "fact", sample_id: "sample", event_ts_utc: "2026-03-01T10:01:00.000Z",
  channel: "Home Wi-Fi/LAN", client_key: "fixture", client_ip: "192.0.2.1",
  destination_ip: "198.51.100.10", destination_port: "443", protocol: "tcp",
  bytes: 1000, bytes_up: 100, bytes_down: 900, direct_bytes: 1000, via_vps_bytes: 0, unknown_bytes: 0,
  route: "Direct", traffic_class: "client", measurement_role: "volume", confidence: "observed",
  byte_confidence: "observed", evidence_level: "flow_sample", allocation_basis: "observed_delta",
};
const missing = {
  ...sample, destination: sample.destination_ip, destination_kind: "ip", destination_confidence: "ip_only",
  dns_status: "no_match", dns_link_confidence: "no_dns_match",
};
function exact(domain = "video.example.invalid") {
  return {
    ...sample, destination: domain, destination_kind: "domain", destination_confidence: "dns_high",
    dns_status: "exact", dns_link_confidence: "high", dns_qname: domain, dns_link_id: "link-" + domain,
    dns_answer_ip: sample.destination_ip, dns_ts_source: "source_seconds",
  };
}

function fixture(t) {
  const previous = process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = join(tmpdir(), randomUUID());
  const db = new Database(":memory:");
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
    else process.env.GHOSTROUTE_CONSOLE_DATA_DIR = previous;
  });
  ensureConsoleSchema(db);
  let step = 0;
  function ingest(row) {
    const dns_links = row.dns_link_id ? [{
      ...row, id: row.dns_link_id, domain: row.dns_qname, link_type: "exact_client_ip",
      confidence: row.dns_link_confidence, flow_event_ts_utc: row.event_ts_utc,
    }] : [];
    insertNormalizedSnapshot(db, {
      type: "traffic_facts", command: "fixture", file: "fixture",
      collectedAt: new Date(Date.parse(sample.event_ts_utc) + ++step * 1000).toISOString(),
      payload: { traffic_facts: [row], dns_links },
    });
    return db.prepare("select * from traffic_facts where fact_id = ?").get(row.fact_id);
  }
  return { db, ingest };
}

test("replayed LAN samples keep a verified name after DNS expiry without replaying bytes or routes", t => {
  const { db, ingest } = fixture(t);
  ingest(exact());
  // An older Console could already have duplicated this proof.
  db.exec("insert into traffic_dns_links select * from traffic_dns_links");
  for (let i = 0; i < 2; i++) {
    const row = ingest({ ...missing, route: "Unknown", direct_bytes: 0, unknown_bytes: 1000 });
    assert.equal(row.destination, exact().destination);
    assert.equal(row.dns_qname, exact().dns_qname);
    assert.equal(row.dns_link_id, exact().dns_link_id);
    assert.equal(row.dns_status, "exact");
    assert.equal(row.unknown_bytes, 1000);
    assert.equal(row.direct_bytes, 0);
  }
  assert.equal(db.prepare("select count(*) from traffic_dns_links").pluck().get(), 1);
  assert.equal(db.prepare("select count(*) from normalized_flows").pluck().get(), 1);
  rebuildPreparedWindows(db, "2026-03-01T10:31:00.000Z");
  assert.deepEqual(db.prepare("select destination_key, bytes from client_destination_by_lane where bucket_granularity='5min'").all(),
    [{ destination_key: exact().destination, bytes: 1000 }]);
});

test("replaying a verified sample replaces only its own DNS proof, even after log rotation", t => {
  const { db, ingest } = fixture(t);
  const first = exact();
  const sibling = { ...first, fact_id: "sibling", sample_id: "other", dns_link_id: "other-link" };
  ingest(sibling);
  ingest(first);
  ingest(first);
  const ids = () => db.prepare("select id from traffic_dns_links order by id").pluck().all();
  assert.deepEqual(ids(), [first.dns_link_id, sibling.dns_link_id]);
  const latest = ingest({ ...first, dns_link_id: "new-link" });
  assert.deepEqual(ids(), ["new-link", sibling.dns_link_id]);
  assert.equal(db.prepare("select snapshot_id from traffic_dns_links where id = ?").pluck().get("new-link"), latest.snapshot_id);
  ingest(exact("other.example.invalid"));
  assert.deepEqual(ids(), [sibling.dns_link_id]);
  assert.equal(db.prepare("select sum(bytes) from traffic_facts").pluck().get(), 2 * first.bytes);
});

test("explicitly rejected stream evidence removes its earlier exact DNS link", t => {
  const { db, ingest } = fixture(t);
  const proof = name_source => JSON.stringify({ sample: { stream_key: "one", name_source } });
  ingest({ ...exact(), evidence_json: proof("flow_host") });
  const rejected = ingest({ ...missing, evidence_json: proof("invalid") });
  assert.equal(rejected.dns_status, "no_match");
  assert.equal(db.prepare("select count(*) from traffic_dns_links").pluck().get(), 0);
});

test("a missing lookup cannot borrow DNS from a different measurement or weaker evidence", t => {
  const { ingest } = fixture(t);
  for (const change of [
    { fact_id: "other" }, { sample_id: "other" }, { client_key: "other" }, { client_ip: "192.0.2.2" },
    { destination: "198.51.100.11", destination_ip: "198.51.100.11" }, { protocol: "udp" },
    { event_ts_utc: "2026-03-01T10:01:01.000Z" }, { destination_port: "8443" },
    { channel: "other" }, { bytes: 900 }, { bytes_up: 90, bytes_down: 910 }, { sample_id: "" },
    { device_key: "other" }, { connections: 3 }, { evidence_level: "connection_event" },
    { dns_link_id: "missing-link" }, { dns_status: "shared", dns_link_confidence: "low" },
  ]) {
    ingest(exact());
    assert.equal(ingest({ ...missing, ...change }).dns_qname, "", JSON.stringify(change));
  }
  for (const change of [
    { dns_link_confidence: "medium" }, { dns_ts_source: "snapshot_approx", dns_status: "approximate_ts" },
    { dns_answer_ip: "198.51.100.11" }, { dns_link_id: "" },
  ]) {
    const fact_id = "weak-" + JSON.stringify(change);
    ingest({ ...exact(), ...change, fact_id });
    assert.equal(ingest({ ...missing, fact_id }).dns_qname, "", JSON.stringify(change));
  }
});

test("conflicting exact answers stay ambiguous even when only one remains in later snapshots", t => {
  const { db, ingest } = fixture(t);
  ingest(exact());
  for (const source of [exact("other.example.invalid"), exact("other.example.invalid"), missing, exact()]) {
    const row = ingest(source);
    assert.equal(row.dns_status, "shared");
    assert.equal(row.destination, sample.destination_ip);
    assert.equal(row.dns_qname, "");
    assert.equal(row.dns_link_id, "");
  }
  assert.deepEqual(db.prepare("select destination, bytes from normalized_flows").all(), [{ destination: sample.destination_ip, bytes: 1000 }]);
  const shared = { ...missing, fact_id: "shared", dns_status: "shared", dns_link_confidence: "low" };
  ingest(shared);
  assert.equal(ingest({ ...exact(), fact_id: shared.fact_id }).dns_status, "shared");
});

test("a competing birth answer survives a replay with only a retained pin", t => {
  const { ingest, db } = fixture(t);
  const key = "1234567890abcdef";
  const evidence = JSON.stringify({sample: {stream_key: key, name_source: "dns_answer",
    connection_name: exact().dns_qname}});
  const conflict = {...missing, connections:1, evidence_json:evidence, dns_status:"shared", dns_link_confidence:"low"};
  const pin = {...exact(), connections:1, evidence_json:evidence, dns_status:"approximate_ts", dns_link_confidence:"medium"};
  ingest(pin);
  ingest(conflict);
  for (const replay of [pin, pin]) {
    const row = ingest(replay);
    assert.equal(row.dns_status, "shared");
    assert.equal(row.dns_qname, "");
    assert.equal(row.destination, sample.destination_ip);
    assert.equal(row.bytes, sample.bytes);
    assert.deepEqual(JSON.parse(row.evidence_json).dns_candidate_domains, []);
  }
  assert.equal(db.prepare("select count(*) from traffic_dns_links").pluck().get(), 0);
  assert.equal(ingest({...pin, fact_id:"independent", sample_id:"independent"}).dns_qname, pin.dns_qname);
});

test("replay preserves the original DNS link type and does not upgrade a witnessed start", t => {
  const { ingest } = fixture(t);
  const start = {...exact(), connections:1, dns_status:"approximate_ts", dns_link_confidence:"medium",
    destination_confidence:"dns_medium", evidence_json:JSON.stringify({dns_link_type:"connection_start"})};
  ingest(start);
  for (let i=0; i<2; i++) {
    const row = ingest({...missing, connections:1});
    assert.equal(row.dns_status, "approximate_ts");
    assert.equal(row.dns_link_confidence, "medium");
    assert.equal(row.dns_qname, start.dns_qname);
    assert.equal(JSON.parse(JSON.parse(row.evidence_json).evidence_json).dns_link_type, "connection_start");
  }
  const other = { ...start, fact_id:"unverified", evidence_json:JSON.stringify({dns_link_type:"recent_answer"}) };
  ingest(other);
  assert.equal(ingest({...missing, connections:1, fact_id:other.fact_id}).dns_qname, "");
});

test("a new stream or an explicitly rejected descriptor cannot recover a stale connection host", t => {
  const { ingest } = fixture(t);
  const host = "a.googlevideo.com";
  const proof = sample => JSON.stringify({sample});
  const row = {...missing, connections:1, destination:host, destination_kind:"domain",
    connection_host:host, destination_confidence:"connection_host", evidence_json:proof({stream_key:"one"})};
  ingest(row);
  const absent = {...missing, connections:1, evidence_json:row.evidence_json};
  assert.equal(ingest(absent).destination, host);
  assert.equal(ingest({...absent,evidence_json:proof({stream_key:"two"})}).destination, sample.destination_ip);
  for (const name_source of ["flow_host", "invalid"]) {
    ingest(row);
    assert.equal(ingest({...absent,evidence_json:proof({stream_key:"one",name_source})}).destination, sample.destination_ip);
  }
});

test("replay of a shared stream cannot narrow its candidates or recover a conflicting name", t => {
  const { ingest } = fixture(t);
  const base = {...missing, connections:1, evidence_json:JSON.stringify({sample:{stream_key:"one",name_source:"shared"}})};
  const shared = {...base, dns_status:"shared", dns_link_confidence:"low",
    dns_candidate_domains:["a.youtube.com","b.googlevideo.com"]};
  ingest(shared);
  const names = row => JSON.parse(row.evidence_json).dns_candidate_domains;
  assert.deepEqual(names(ingest(base)), shared.dns_candidate_domains);
  const other = {...shared, dns_candidate_domains:["a.youtube.com","zoom.us"]};
  ingest(other);
  const replay = ingest(shared);
  assert.deepEqual(names(replay), [...shared.dns_candidate_domains,"zoom.us"]);
  assert.equal(replay.dns_status, "shared");
  assert.equal(replay.dns_qname, "");
  assert.equal(replay.destination, base.destination_ip);
});
