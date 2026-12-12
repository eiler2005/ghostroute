import test from "node:test";
import assert from "node:assert/strict";
import { dashboardChannels, dashboardRankings, dashboardTodayPoints } from "../src/lib/dashboard-view.mjs";

test("empty rankings contain no invented traffic or activity", () => {
  const view = dashboardRankings({
    devices: [{ bytes: 0 }],
    flows: [{ bytes: 0 }, { bytes: 140, measurement_kind: "connection_event" }],
  });
  for (const key of ["inventoryTopClients", "topDestinations", "topApps", "serviceTraffic", "latestDecisions", "needsAttribution"]) {
    assert.deepEqual(view[key], []);
  }
  assert.ok(Object.values(view.intelligenceSummary).every(value => value === 0));
});

test("client percentages preserve the full window including rounded zero", () => {
  const prepared = dashboardRankings({ dashboardAnalytics: {
    topClients: [{ bytes: 3, sharePct: 0 }, { bytes: 2 }],
    trafficReconciliation: { clientEvidenceBytes: 1200, summaryBytes: 42, destinationEvidenceBytes: 4 },
  } });
  assert.equal(prepared.inventoryTopClients[0].sharePct, 0);
  assert.equal(prepared.inventoryTopClients[1].sharePct, 0);
});

test("fallback client rankings use all client bytes before truncation", () => {
  const devices = [1, 2, 3, 4, 5, 6].map(bytes => ({ bytes }));
  const result = dashboardRankings({ devices }).inventoryTopClients;
  assert.deepEqual(result.map(row => row.bytes), [6, 5, 4, 3, 2]);
  assert.equal(result[0].sharePct, Math.round(600 / 21));
});

test("app and destination shares each use their own displayed evidence and bars compare to the leader", () => {
  const view = dashboardRankings({ dashboardAnalytics: {
    trafficReconciliation: { clientEvidenceBytes: 4000, destinationEvidenceBytes: 1000, summaryBytes: 9000 },
    topAppFamilies: [80, 20, 20, 20, 20, 10].map(bytes => ({ bytes, sharePct: 1 })),
    topDestinations: [{ bytes: 30, sharePct: 5 }, { bytes: 10, sharePct: 2 }],
  } });
  assert.equal(view.topApps.length, 5);
  assert.equal(view.topApps[0].sharePct, 50);
  assert.equal(view.topApps[1].relativePct, 25);
  assert.deepEqual(view.topDestinations.map(row => row.sharePct), [75, 25]);
  assert.equal(view.topDestinations[0].relativePct, 100);
});

test("route counters preserve explicit zeros and leave unmeasured bytes unattributed", () => {
  const { inventoryTopClients } = dashboardRankings({ devices: [
    { bytes: 60, route: "Direct", via_vps_bytes: 0, direct_bytes: 0 },
    { totalBytes: 30, viaVpsBytes: 10, directBytes: 5 },
    { bytes: 7 },
  ] });
  assert.deepEqual(inventoryTopClients.map(row => [row.viaVpsBytes, row.directBytes, row.unknownBytes]), [
    [0, 0, 60], [10, 5, 15], [0, 0, 7],
  ]);
});

test("fallback destination aggregation keeps accounting and service evidence separate", () => {
  const base = { destination: "sample.test.invalid", dns_qname: "sample.test.invalid", trafficClass: "client" };
  const rows = [
    { ...base, bytes: 12, route: "VPS", via_vps_bytes: 0, unknown_bytes: 12 },
    { ...base, bytes: 4, route: "Direct" },
    { ...base, bytes: 2, trafficClass: "service_background" },
    { ...base, bytes: 80, accounting_bucket: true },
  ];
  const view = dashboardRankings({ flows: rows });
  assert.equal(view.topDestinations.length, 1);
  const [site] = view.topDestinations;
  assert.deepEqual([site.bytes, site.viaVpsBytes, site.directBytes, site.unknownBytes], [16, 0, 4, 12]);
  assert.equal(view.serviceTraffic[0].bytes, 2);
  assert.equal(view.latestDecisions.length, 2);
});

test("today's chart uses daily data for the same traffic class even when the dashboard period changes", () => {
  const read = amount => ({ dashboardAnalytics: { trafficToday: { points: [{ totalBytes: amount }] } } });
  assert.equal(dashboardTodayPoints(read(10), { period: "today" }, assert.fail)[0].totalBytes, 10);
  for (const period of ["week", "month"]) {
    const points = dashboardTodayPoints(read(300), { period, trafficClass: "client" }, filters => {
      assert.deepEqual(filters, { period: "today", trafficClass: "client" });
      return read(10);
    });
    assert.equal(points[0].totalBytes, 10);
    assert.deepEqual(dashboardTodayPoints(read(300), { period }, () => ({})), []);
  }
});

test("channel shares distinguish missing from zero and use channel measurements only", () => {
  assert.deepEqual(dashboardChannels([]), { total: null, parts: [] });
  const zero = dashboardChannels([{ channel: "Unknown", bytes: 0 }]);
  assert.equal(zero.total, 0);
  assert.equal(zero.parts[0].share, 0);
  const result = dashboardChannels([{ channel: "One", bytes: 40 }, { channel: "Two", bytes: 10 }]);
  assert.equal(result.total, 50);
  assert.deepEqual(result.parts.map(row => [row.share, row.offset, row.relativePct]), [[80, 0, 100], [20, 80, 25]]);
});
