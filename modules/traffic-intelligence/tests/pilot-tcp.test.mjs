import test from "node:test";
import assert from "node:assert/strict";
import { createTcpBreakdown, summarizeTcp } from "../lib/pilot-tcp.mjs";

const epoch = 3660;
const iso = s => new Date(s * 1000).toISOString();
const row = (over = {}) => {
  const bytes = over.bytes ?? 1000;
  return { client_key: "abc", client_ip: "192.0.2.1", destination_ip: "198.51.100.1", bytes, bytes_down: bytes, destination_port: 443, via_vps_bytes: 0,
    direct_bytes: 0, unknown_bytes: bytes, dns_status: "no_match", destination_kind: "ip", ...over };
};
const sample = (over = {}) => ({ connection_start_utc: iso(epoch + 10), connections: 1,
  stream_key: "0123456789abcdef", source: "conntrack_event_delta", ...over });
const exclusive = ["non_443_bytes", "no_valid_birth_bytes", "prior_interval_birth_bytes",
  "no_single_stream_bytes", "rejected_name_evidence_bytes", "eligible_tcp_bytes"];
const routes = ["via_vps_bytes", "direct_bytes", "unknown_bytes"];
const keys = [...exclusive, ...routes, "max_row_bytes", "download_bytes"];
const sum = (out, list) => list.reduce((n, k) => n + out[k], 0);
const only = (out, key, bytes) => {
  for (const k of exclusive) assert.equal(out[k], k === key ? bytes : 0);
};

test("eligible row lands in eligible_tcp_bytes with totals", () => {
  const b = createTcpBreakdown();
  b.observe(row({ bytes: 5000 }), sample(), epoch);
  const out = b.finish();
  only(out, "eligible_tcp_bytes", 5000);
  assert.equal(out.unknown_bytes, 5000);
  assert.equal(out.max_row_bytes, 5000);
  assert.equal(out.download_bytes, 5000);
});

test("empty poll finishes with all zeros", () => {
  const out = createTcpBreakdown().finish();
  for (const k of keys) assert.equal(out[k], 0);
});

test("non-443 wins over every other defect", () => {
  const b = createTcpBreakdown();
  b.observe(row({ destination_port: 8443, sni: "x.example", bytes: 7 }),
    sample({ connections: 3, connection_start_utc: undefined }), epoch);
  only(b.finish(), "non_443_bytes", 7);
});

test("birth buckets: missing, fractional, prior interval, future, edges", () => {
  const cases = [
    [sample({ connection_start_utc: undefined }), "no_valid_birth_bytes"],
    [sample({ connection_start_utc: new Date((epoch + 10) * 1000 + 250).toISOString() }), "no_valid_birth_bytes"],
    [sample({ connection_start_utc: iso(epoch - 1) }), "prior_interval_birth_bytes"],
    [sample({ connection_start_utc: iso(epoch + 300) }), "no_valid_birth_bytes"],
    [sample({ connection_start_utc: iso(epoch) }), "eligible_tcp_bytes"],
    [sample({ connection_start_utc: iso(epoch + 299) }), "eligible_tcp_bytes"],
  ];
  for (const [s, key] of cases) {
    const b = createTcpBreakdown();
    b.observe(row({ bytes: 11 }), s, epoch);
    only(b.finish(), key, 11);
  }
});

test("no reliable single-stream id", () => {
  const cases = [
    [row(), sample({ connections: 2 })],
    [row(), sample({ stream_key: "not-hex" })],
    [row(), sample({ source: "netflow" })],
    [row({ client_key: "" }), sample()],
  ];
  for (const [r, s] of cases) {
    const b = createTcpBreakdown();
    b.observe(r, s, epoch);
    only(b.finish(), "no_single_stream_bytes", 1000);
  }
});

test("ambiguous or rejected name evidence", () => {
  const cases = [
    [row({ sni: "a.example" }), sample()],
    [row({ connection_host: "b.example" }), sample()],
    [row({ dns_qname: "c.example" }), sample()],
    [row({ dns_link_id: "d1" }), sample()],
    [row({ dns_status: "matched" }), sample()],
    [row({ destination_kind: "domain" }), sample()],
    [row({ dns_candidate_domains: ["e.example"] }), sample()],
    [row(), sample({ name_source: "tls" })],
    [row(), sample({ connection_name: "f.example" })],
  ];
  for (const [r, s] of cases) {
    const b = createTcpBreakdown();
    b.observe(r, s, epoch);
    only(b.finish(), "rejected_name_evidence_bytes", 1000);
  }
});

test("route split is additive and independent of the exclusive breakdown", () => {
  const b = createTcpBreakdown();
  b.observe(row({ bytes: 100, via_vps_bytes: 100, unknown_bytes: 0 }), sample(), epoch);
  b.observe(row({ bytes: 200, destination_port: 8443, via_vps_bytes: 200, unknown_bytes: 0 }), sample(), epoch);
  b.observe(row({ bytes: 300, direct_bytes: 300, unknown_bytes: 0 }), sample(), epoch);
  b.observe(row({ bytes: 400 }), sample(), epoch);
  const out = b.finish();
  assert.equal(out.via_vps_bytes, 300);
  assert.equal(out.direct_bytes, 300);
  assert.equal(out.unknown_bytes, 400);
  assert.equal(out.non_443_bytes, 200);
  assert.equal(sum(out, routes), 1000);
  assert.equal(sum(out, exclusive), 1000);
});

test("max row bytes and download direction", () => {
  const b = createTcpBreakdown();
  b.observe(row({ bytes: 100 }), sample(), epoch);
  b.observe(row({ bytes: 900, bytes_down: 0 }), sample(), epoch);
  b.observe(row({ bytes: 300 }), sample(), epoch);
  const out = b.finish();
  assert.equal(out.max_row_bytes, 900);
  assert.equal(out.download_bytes, 400);
});

test("mixed poll keeps both breakdowns balanced", () => {
  const b = createTcpBreakdown();
  const rows = [
    [row({ bytes: 5 }), sample()],
    [row({ bytes: 50, destination_port: 8080 }), sample()],
    [row({ bytes: 500 }), sample({ connection_start_utc: iso(epoch - 30) })],
    [row({ bytes: 5000 }), sample({ connections: 4 })],
    [row({ bytes: 50000, sni: "g.example" }), sample()],
    [row({ bytes: 500000 }), sample()],
  ];
  for (const [r, s] of rows) b.observe(r, s, epoch);
  const out = b.finish();
  assert.equal(sum(out, exclusive), 555555);
  assert.equal(sum(out, routes), 555555);
});

test("rejects invalid input", () => {
  assert.throws(() => createTcpBreakdown().observe(row(), sample(), 3600), /rejected/);
  assert.throws(() => createTcpBreakdown().observe(row({ bytes: -1 }), sample(), epoch), /rejected/);
  assert.throws(() => createTcpBreakdown().observe(row({ bytes: 1.5 }), sample(), epoch), /rejected/);
  assert.throws(() => createTcpBreakdown().observe(row(), sample(), epoch, 42), /rejected/);
  const b = createTcpBreakdown();
  b.observe(row(), sample(), epoch);
  assert.throws(() => b.observe(row(), sample(), epoch + 300), /rejected/);
});

test("finish is JSON-safe integers only and returns a copy", () => {
  const b = createTcpBreakdown();
  b.observe(row({ bytes: 42 }), sample(), epoch);
  const out = b.finish();
  assert.deepEqual(Object.keys(out).sort(), [...keys].sort());
  for (const k of keys) assert.ok(Number.isSafeInteger(out[k]));
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
  out.eligible_tcp_bytes = 999;
  assert.equal(b.finish().eligible_tcp_bytes, 42);
});

test("per-poll instances are independent", () => {
  const a = createTcpBreakdown(), b = createTcpBreakdown();
  a.observe(row({ bytes: 1 }), sample(), epoch);
  b.observe(row({ bytes: 2 }), sample({ connection_start_utc: iso(epoch + 310) }), epoch + 300);
  assert.equal(a.finish().eligible_tcp_bytes, 1);
  assert.equal(b.finish().eligible_tcp_bytes, 2);
  assert.equal(a.finish().max_row_bytes, 1);
});

test("poll summaries keep the largest row, reject unbalanced routes and exclude duplicate streams", () => {
  const b = createTcpBreakdown();
  b.observe(row({ bytes_down: 200, direct_bytes: 400, unknown_bytes: 600 }), sample(), epoch, true);
  const x = b.finish();
  assert.equal(x.no_single_stream_bytes, 1000);
  assert.equal(summarizeTcp([x, x]).max_row_bytes, 1000);
  assert.equal(summarizeTcp([x, x]).download_bytes, 400);
  assert.throws(() => summarizeTcp([{ ...x, direct_bytes: 401 }]));
  assert.throws(() => b.observe(row({ direct_bytes: 7 }), sample(), epoch));
});
