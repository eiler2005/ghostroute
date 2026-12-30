import test from "node:test";
import assert from "node:assert/strict";
import { replayPairs } from "../lib/pilot-continuation.mjs";

const E = 1770000060, PEER = "192.0.2.10|198.51.100.7";
const iso = s => new Date(s * 1000).toISOString();
const point = () => ({ mode: "dns", eligibleBytes: 0, additionalNames: 0, appsOnNewNames: 0, combinedGain: 0 });
function make() {
  const row = { client_key: "owner-a", client_ip: "192.0.2.10", destination_ip: "198.51.100.7",
    destination_port: 443, protocol: "tcp", dns_status: "no_match", destination_kind: "ip", bytes: 100 };
  const sample = { connection_start_utc: iso(E + 30), connections: 1, stream_key: "0123456789abcdef",
    source: "conntrack_event_delta" };
  const dns = { epoch: E, mode: "dns", status: "complete", reason: "complete", capped: 0, dropped: 0,
    facts: 7, stable: true, records: new Map([[PEER, [{ at: E + 10, ttl: 120, host: "example.test" }]]]) };
  return { dns, p1: point(), p2: point(), obs: { row, sample, full: true, duplicate: false },
    later: { row: { ...row }, sample: { ...sample }, full: true, duplicate: false } };
}
function run(f, second = E + 300) {
  const tls = { epoch: second, mode: "tcp", status: "complete", reason: "ok", capped: 0, dropped: 0,
    facts: 7, stable: true, records: new Map() };
  replayPairs([[E, [f.obs]], [second, [f.later]]], new Map(), new Map([[E, f.dns], [second, tls]]),
    new Map([[E, { facts: 7 }], [second, { facts: 7 }]]), new Map(), new Map([[E, f.p1], [second, f.p2]]));
  return [f.p1, f.p2];
}

test("gap after the first interval drops continuation", () => {
  assert.equal(run(make())[1].continuedNames, 100);
  const [first, gap] = run(make(), E + 600);
  assert.equal(first.directNames, 100);
  assert.equal(gap.additionalNames, 0);
});

test("identity changes and duplicate flag break the continuation tuple", () => {
  for (const change of [
    o => { o.sample.stream_key = "fedcba9876543210"; },
    o => { o.sample.connection_start_utc = iso(E + 31); },
    o => { o.row.destination_ip = "198.51.100.8"; },
    o => { o.row.client_ip = "192.0.2.11"; },
    o => { o.row.destination_port = 8443; },
    o => { o.row.channel = "other"; },
    o => { o.row.client_key = "owner-b"; },
    o => { o.duplicate = true; }]) {
    const f = make();
    change(f.later);
    const [first, second] = run(f);
    assert.equal(first.directNames, 100);
    assert.equal(second.additionalNames, 0);
  }
});

test("conflicting DNS hosts and stale TTL block direct naming", () => {
  const conflict = make();
  conflict.dns.records.get(PEER).push({ at: E + 20, ttl: 120, host: "other.test" });
  assert.equal(run(conflict)[0].additionalNames, 0);
  const stale = make();
  stale.dns.records.get(PEER)[0].ttl = 5;
  const [p] = run(stale);
  assert.equal(p.eligibleBytes, 100);
  assert.equal(p.additionalNames, 0);
});

test("capped, dropped, fact-mismatched and refused receipts are rejected", () => {
  for (const bad of [d => { d.capped = 1; }, d => { d.dropped = 1; }, d => { d.facts = 8; },
    d => { d.status = "skipped"; d.reason = "low_ram"; }]) {
    const f = make();
    bad(f.dns);
    const [p] = run(f);
    assert.equal(p.eligibleBytes, 100);
    assert.equal(p.additionalNames, 0);
  }
});

test("an owner change blocks reuse even if the addresses still match", () => {
  const f = make();
  f.dns.stable = false;
  const [direct, next] = run(f);
  assert.equal(direct.directNames, 100);
  assert.equal(next.continuedNames, 0);
});
