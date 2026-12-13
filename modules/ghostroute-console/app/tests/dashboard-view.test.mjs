import test from "node:test";
import assert from "node:assert/strict";
import { preparedEvidenceRankings } from "../src/lib/dashboard-analytics.mjs";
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

test("app and destination shares use the entire detail window and bars compare to the leader", () => {
  const view = dashboardRankings({ dashboardAnalytics: {
    trafficReconciliation: { clientEvidenceBytes: 4000, destinationEvidenceBytes: 1000, summaryBytes: 9000 },
    topAppFamilies: [80, 20, 20, 20, 20, 10].map(bytes => ({ bytes, sharePct: 1 })),
    topDestinations: [{ bytes: 30, sharePct: 5 }, { bytes: 10, sharePct: 2 }],
  } }, 1000);
  assert.equal(view.topApps.length, 5);
  assert.equal(view.topApps[0].sharePct, 8);
  assert.equal(view.topApps[1].relativePct, 25);
  assert.deepEqual(view.topDestinations.map(row => row.sharePct), [3, 1]);
  assert.equal(view.topDestinations[0].relativePct, 100);
});

test("coverage includes IP-only traffic and aggregates streaming hosts before the display cut", () => {
  const rows = [
    { destination: "www.youtube.com", bytes: 3 },
    { destination: "sample.googlevideo.com", bytes: 7 },
    ...Array.from({ length: 5 }, (_, i) => ({ destination: `site${i}.example.invalid`, bytes: 2 })),
    { destination: "192.0.2.10", destination_ip: "192.0.2.10", bytes: 980 },
  ];
  const stats = preparedEvidenceRankings(rows, 1000);
  assert.deepEqual(stats.detailCoverage, { detailBytes: 1000, destinationBytes: 20, appBytes: 10 });
  assert.equal(stats.topDestinations.length, 5);
  assert.equal(stats.topAppFamilies[0].app_family, "YouTube");
  assert.equal(stats.topAppFamilies[0].bytes, 10);
  const model = { dashboardAnalytics: stats };
  assert.equal(dashboardRankings(model, 1000).topApps[0].sharePct, 1);
  for (const previous of [undefined, 0]) {
    const view = dashboardRankings(model, previous);
    assert.equal(view.topApps[0].sharePct, null);
    assert.equal(view.topDestinations[0].sharePct, null);
  }
});

test("shared answers and provider-only rows stay outside dashboard rankings, including the fallback", () => {
  const anonymous = [
    { destination: "192.0.2.10", destination_ip: "192.0.2.10", provider: "Google", category: "ip_asn.network_provider.google",
      dns_status: "shared", bytes: 800 },
    { destination: "Google Inc. network", provider: "Google", attribution_source: "provider_hint", bytes: 100 },
    { destination: "video.invalid", dns_status: "shared", dns_qname: "www.youtube.com", bytes: 50 },
  ];
  const stats = preparedEvidenceRankings(anonymous, 950);
  assert.deepEqual(stats.detailCoverage, { detailBytes: 950, destinationBytes: 0, appBytes: 0 });
  const fallback = dashboardRankings({ dashboardAnalytics: stats, flows: anonymous }, 950);
  assert.deepEqual(fallback.topDestinations, []);
  assert.deepEqual(fallback.topApps, []);

  const evidence = preparedEvidenceRankings([...anonymous,
    { destination: "media.example.invalid", provider: "Google", bytes: 25 },
    { destination: "192.0.2.11", sni: "sample.googlevideo.com", bytes: 25 },
  ], 1000);
  assert.deepEqual(evidence.detailCoverage, { detailBytes: 1000, destinationBytes: 50, appBytes: 25 });
  assert.deepEqual(evidence.topAppFamilies.map(row => [row.app_family, row.bytes]), [["YouTube", 25]]);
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
