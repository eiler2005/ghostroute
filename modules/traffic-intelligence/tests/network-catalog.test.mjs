import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkLookup, readNetworkCatalog } from "../lib/network-catalog.mjs";
import { trafficDetails } from "../lib/traffic-details.mjs";

const now = Date.parse("2026-01-02T03:46:05Z");
const generatedAt = "2026-01-02T03:00:00Z";
const ip = octet => `192.0.2.${octet}`;
const num = octet => 0xc0000200 + octet;
const span = (low, high, ...label) => [num(low), num(high), ...label];
const day = 86_400_000;

function fixture() {
  return {
    version: 1, generatedAt, prefixTime: generatedAt, originChecksum: "f".repeat(64),
    origins: [span(10, 29, "google"), span(30, 39, "apple"), span(40, 49, "cloudflare")],
    google: [span(12, 25), span(30, 31), span(90, 91)],
    cloud: [span(20, 25), span(27, 27), span(34, 35)],
  };
}

test("ownership needs consistent evidence and Cloud has its own bucket", () => {
  const lookup = networkLookup(fixture(), now);
  for (const [octet, expected] of [
    [10, null], [12, "google"], [19, "google"], [20, "google_cloud"], [25, "google_cloud"],
    [26, null], [27, null], [30, null], [32, "apple"], [34, null], [39, "apple"],
    [40, "cloudflare"], [49, "cloudflare"], [50, null], [90, null],
  ]) {
    assert.equal(lookup(ip(octet)), expected, ip(octet));
  }
  for (const malformed of [null, 0xc0000214, "192.0.2.020", "::ffff:192.0.2.20", "192.0.2.20:443", "192.0.2.256"]) {
    assert.equal(lookup(malformed), null);
  }
  const withoutOffset = { ...fixture(), prefixTime: generatedAt.slice(0, -1) };
  assert.equal(networkLookup(withoutOffset, now)(ip(20)), "google_cloud");
});

test("the index rejects stale, ambiguous or malformed ranges and labels", () => {
  for (const invalid of [
    { version: 2 },
    { generatedAt: "not-a-date" },
    { generatedAt: new Date(now - 7 * day - 1).toISOString() },
    { generatedAt: new Date(now + 30_001).toISOString() },
    { prefixTime: "not-a-date" },
    { prefixTime: new Date(now - 7 * day - 1).toISOString() },
    { originChecksum: "f".repeat(63) },
    { originChecksum: "g".repeat(64) },
    { origins: [span(20, 25, "google"), span(25, 29, "apple")] },
    { origins: [span(30, 39, "apple"), span(20, 25, "google")] },
    { origins: [span(10, 20, "google_cloud")] },
    { origins: [span(10, 20, "fixture-owner")] },
    { origins: [[-1, 0, "google"]] },
    { origins: [[0, 0x100000000, "google"]] },
    { google: [span(20, 19)] },
    { cloud: [] },
    { cloud: [[0.5, 1]] },
    { cloud: [[0, 1, "unexpected"]] },
  ]) {
    assert.throws(() => networkLookup({ ...fixture(), ...invalid }, now), JSON.stringify(invalid));
  }
});

test("an invalid or unsafe local file degrades enrichment", t => {
  const dir = mkdtempSync(join(tmpdir(), "network-catalog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "networks.json");
  assert.equal(readNetworkCatalog(file, now), null);
  assert.equal(readNetworkCatalog(dir, now), null);
  for (const invalid of ["{", "false", "0", '""', "null", "[]"]) {
    writeFileSync(file, invalid);
    assert.equal(readNetworkCatalog(file, now), null);
  }
  writeFileSync(file, JSON.stringify(fixture()));
  assert.equal(readNetworkCatalog(file, now + 8 * day), null);
  assert.equal(readNetworkCatalog(file, now).lookup(ip(20)), "google_cloud");
  const symbolic = join(dir, "symbolic");
  symlinkSync(file, symbolic);
  assert.equal(readNetworkCatalog(symbolic, now), null);
  const hard = join(dir, "hard");
  linkSync(file, hard);
  assert.equal(readNetworkCatalog(file, now), null);
  rmSync(hard);
  truncateSync(file, 4 * 1024 * 1024 + 1);
  assert.equal(readNetworkCatalog(file, now), null);
});

const window = { firstSampleUtc: "2026-01-02T03:01:00Z", lastSampleUtc: "2026-01-02T03:46:00Z" };
const coverage = {
  ...window, flowBytes: 210, destinations: { identifiedBytes: 100 },
  applications: { identifiedCatalogBytes: 100, consensusBytes: 10 },
  trafficTypes: { typedBytes: 100 },
  selectedFullVps: { flowBytes: 180, udpBytes: 80, identifiedBytes: 100, unidentifiedUdpBytes: 80 },
};
const primary = "private-fixture-primary";
const ambiguous = "private-fixture-conflict";
const last = Date.parse(window.lastSampleUtc) / 1000 - 300;

function details(catalog) {
  const report = trafficDetails(catalog);
  const samples = [
    { destination: 20, up: 20, down: 80, key: primary, client: 100, named: true, selected: true },
    { destination: 21, up: 10, down: 50, key: primary, client: 100, udp: true, selected: true },
    { destination: 32, up: 7, down: 23, key: ambiguous, client: 101 },
    { destination: 28, up: 6, down: 14, key: ambiguous, client: 102, udp: true, selected: true },
  ];
  for (const sample of samples) {
    const row = {
      destination_ip: ip(sample.destination), client_ip: ip(sample.client), client_key: sample.key,
      bytes: sample.up + sample.down, bytes_up: sample.up, bytes_down: sample.down,
      protocol: sample.udp ? "udp" : "tcp", destination_port: 443,
    };
    const client = report.observe(row, sample.selected);
    if (sample.named) {
      report.identified(row, true);
      report.type("video_streaming", "high", row.bytes);
      report.consensus(10);
    } else {
      report.unnamed(row);
      if (sample.client === 100) report.p2p(client, 10);
    }
  }
  return report;
}

test("catalog enrichment only adds unnamed directional groups and withholds an ambiguous client", () => {
  const indexed = { generatedAt, lookup: networkLookup(fixture(), now) };
  const { intelligence, clients } = details(indexed).finish(coverage);
  const degraded = details(null).finish(coverage).intelligence;
  assert.deepEqual(intelligence.networks, [
    { key: "google_cloud", downloadBytes: 50, uploadBytes: 10 },
    { key: "apple", downloadBytes: 23, uploadBytes: 7 },
  ]);
  assert.deepEqual(degraded.networks, []);
  assert.deepEqual(intelligence, { ...degraded, networks: intelligence.networks, catalogAt: generatedAt });
  assert.equal(intelligence.flowBytes, 210);
  assert.equal(intelligence.downloadBytes, 167);
  assert.equal(intelligence.uploadBytes, 43);
  assert.equal(intelligence.namedBytes, 100);
  assert.equal(intelligence.appBytes, 100);
  assert.equal(intelligence.typedBytes, 100);
  assert.equal(intelligence.udpHttpsBytes, 80);
  assert.deepEqual(intelligence.fullVps, coverage.selectedFullVps);
  const hash = createHash("sha256").update(primary).digest("hex");
  assert.deepEqual(Object.keys(clients), [hash]);
  assert.equal(clients[hash].flowBytes, 160);
  assert.equal(clients[hash].typedBytes, 100);
  const serialized = JSON.stringify({ intelligence, clients });
  for (const secret of [primary, ambiguous, ip(20), ip(21), ip(32), ip(100), ip(101), ip(102)]) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.throws(() => details(indexed).finish({ ...coverage, flowBytes: 211 }), /Inconsistent detail totals/);
});

test("collector observations preserve complete, skipped and missing counts without fabricating bytes", () => {
  const report = details(null);
  const events = [
    { epoch: last, reason: "complete", omitted: "private-fixture-observer" },
    { epoch: last - 300, reason: "memory" },
    { epoch: last - 900, reason: "memory" },
    { epoch: last - 1200, reason: "load" },
    { epoch: last - 1500, reason: "private_fixture_observer" },
    { epoch: last + 300, reason: "complete" },
    { epoch: last - 2700, reason: "complete" },
  ];
  const result = report.finish(coverage, events).intelligence;
  assert.deepEqual({ ...result.collector, reasons: { ...result.collector.reasons } }, {
    slots: 9, complete: 1, skipped: 4, missing: 4, reasons: { memory: 2, load: 1, other: 1 },
  });
  assert.deepEqual({ ...result, collector: null }, report.finish(coverage).intelligence);
  assert.equal(JSON.stringify(result).includes("private-fixture-observer"), false);
  assert.equal(JSON.stringify(result).includes("private_fixture_observer"), false);
  for (const bad of [null, [], [events[0], events[0]], [{ epoch: last + 1, reason: "complete" }],
    [{ epoch: last, reason: "fixture.example.invalid" }], Array(13).fill(events[0]),
    [events[0], events.at(-1), events.at(-1)]]) {
    assert.equal(report.finish(coverage, bad).intelligence.collector, null);
  }
});
