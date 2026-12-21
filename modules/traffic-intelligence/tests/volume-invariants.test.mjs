import test from "node:test";
import assert from "node:assert/strict";
import {
  cumulativeClientTrafficToday, destinationAttributionCoverage, preparedEvidenceRankings,
  readDashboardSnapshot, routeByteSplit,
} from "../lib/accounting/dashboard-analytics.mjs";

const GiB = 2 ** 30;
const midnight = "2026-03-15T21:00:00.000Z";
const now = new Date("2026-03-16T03:00:00+03:00");

test("a large anonymous UDP stream changes flow coverage without inventing a site or an app", () => {
  const panel = preparedEvidenceRankings([
    { destination: "video.example.invalid", bytes: GiB },
    { destination: "198.51.100.11", bytes: 7 * GiB, protocol: "udp", route: "Unknown" },
  ], 8 * GiB);
  assert.equal(destinationAttributionCoverage(panel.detailCoverage).coverage_pct, 12.5);
  assert.equal(panel.topDestinations.length, 1);
  assert.deepEqual(panel.topAppFamilies, []);
  assert.equal(panel.detailCoverage.appBytes, 0);
});

test("coverage includes named bytes below both UI cutoffs and is independent of row order", () => {
  const rows = Array.from({ length: 270 }, (_, n) => ({
    destination: `site-${n}.example.invalid`, bytes: n + 1,
  }));
  const named = 270 * 271 / 2;
  for (const list of [rows, rows.toReversed()]) {
    const panel = preparedEvidenceRankings(list, 2 * named);
    assert.equal(panel.detailCoverage.destinationBytes, named);
    assert.equal(panel.topDestinations.length, 5);
    assert.deepEqual(panel.topDestinations.map(r => r.bytes), [270, 269, 268, 267, 266]);
    assert.equal(destinationAttributionCoverage(panel.detailCoverage).coverage_pct, 50);
  }
});

test("shared names, hints, residual and estimated bytes cannot turn into measured destinations", () => {
  const flags = [
    { dns_status: "shared" }, { raw: { dns_status: "shared" } }, { accounting_bucket: true },
    { attribution_source: "aggregate_residual" }, { raw: { byte_confidence: "estimated" } },
    { attribution_source: "provider_hint" }, { attribution_source: "dns_inferred" },
  ];
  const rows = flags.map(flag => ({ destination: "cdn.example.invalid", bytes: GiB, ...flag }));
  const panel = preparedEvidenceRankings(rows, flags.length * GiB);
  assert.deepEqual(panel.topDestinations, []);
  assert.equal(destinationAttributionCoverage(panel.detailCoverage).coverage_pct, 0);
});

test("legacy coverage remains byte weighted while WAN and client counters move independently", () => {
  for (const client of [0, 1, 4 * GiB, 90 * GiB]) {
    for (const wan of [null, 0, 32 * GiB]) {
      const row = Object.freeze({
        detailCoverage: { detailBytes: 7 * GiB, destinationBytes: 5 * GiB },
        totals: { observedBytes: client }, wan,
        destinationAttributionCoverage: { denominator: "observed_client", coverage_pct: 700 },
      });
      const result = readDashboardSnapshot(row);
      assert.equal(result.destinationAttributionCoverage.coverage_pct, 71.4);
      assert.equal(result.destinationAttributionCoverage.unattributed_bytes, 2 * GiB);
      assert.equal(result.totals.observedBytes, client);
      assert.equal(result.wan, wan);
    }
  }
});

test("a matching denominator tag cannot authorize a damaged or stale percentage", () => {
  const stale = {
    denominator: "flow_detail", observed_bytes: 10, attributed_bytes: 7,
    unattributed_bytes: 3, coverage_pct: 170,
  };
  const result = readDashboardSnapshot({
    detailCoverage: { detailBytes: 20, destinationBytes: 7 },
    destinationAttributionCoverage: stale,
    dashboardAnalytics: { trafficReconciliation: { destinationEvidenceBytes: 10 } },
  });
  assert.equal(result.destinationAttributionCoverage.coverage_pct, 35);
  assert.equal(result.dashboardAnalytics.trafficReconciliation.destinationEvidenceBytes, 20);
  assert.equal(readDashboardSnapshot({ destinationAttributionCoverage: stale }).destinationAttributionCoverage, null);
});

test("named and unnamed bytes partition every valid sample including large and sub-percent shares", () => {
  for (const total of [1, 25, 1000, 50001, 11 * GiB, Number.MAX_SAFE_INTEGER]) {
    for (const share of [0, 0.0001, 0.45, 0.5, 0.8, 0.99, 1]) {
      const named = Math.floor(total * share);
      const c = destinationAttributionCoverage({ detailBytes: total, destinationBytes: named });
      assert.equal(c.observed_bytes, total);
      assert.equal(c.attributed_bytes + c.unattributed_bytes, total);
      assert.ok(c.coverage_pct >= 0 && c.coverage_pct <= 100);
      assert.ok(Math.abs(c.coverage_pct - 100 * named / total) <= 0.050001);
    }
  }
  assert.equal(destinationAttributionCoverage({ detailBytes: 2 ** 53, destinationBytes: 1 }), null);
});

test("an overallocated split of an odd byte count cannot manufacture a byte by rounding twice", () => {
  for (const total of [1, 3, 5, GiB + 1]) {
    const split = routeByteSplit({ bytes: total, via_vps_bytes: total, direct_bytes: total });
    assert.equal(split.viaVpsBytes + split.directBytes + split.unknownBytes, total);
  }
});

test("negative route evidence cannot publish a negative route or enlarge another one", () => {
  const split = routeByteSplit({ bytes: 9, via_vps_bytes: -2, direct_bytes: 6 });
  assert.deepEqual(split, { totalBytes: 9, viaVpsBytes: 0, directBytes: 6, unknownBytes: 3 });
});

test("explicit unknown bytes take priority over a route label, including an opaque accelerated flow", () => {
  const split = routeByteSplit({ route: "VPS", bytes: GiB, unknown_bytes: GiB });
  assert.deepEqual(split, { totalBytes: GiB, viaVpsBytes: 0, directBytes: 0, unknownBytes: GiB });
});

test("a sparse cumulative chart starts at Moscow midnight and never fills gaps with future bytes", () => {
  const rows = [
    { collected_at: "2026-03-16T02:03:00+03:00", bytes: 2 * GiB, route: "Direct" },
    { collected_at: midnight, bytes: 3 * GiB, route: "VPS" },
    { collected_at: "2026-03-15T20:59:59Z", bytes: 90 * GiB },
    { collected_at: "2026-03-16T02:59:59+03:00", bytes: GiB, route: "Unknown" },
    { collected_at: "2026-03-16T03:00:01+03:00", bytes: 17 * GiB },
  ];
  const chart = cumulativeClientTrafficToday(rows, now);
  assert.equal(chart.totalBytes, 6 * GiB);
  assert.deepEqual(chart.points.map(p => p.hour), ["00:00", "02:00"]);
  assert.deepEqual(chart.points.map(p => p.totalBytes), [3 * GiB, 6 * GiB]);
  for (const point of chart.points) {
    assert.equal(point.viaVpsBytes + point.directBytes + point.unknownBytes, point.totalBytes);
  }
  assert.deepEqual(cumulativeClientTrafficToday(rows.toReversed(), now), chart);
});
