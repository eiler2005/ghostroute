import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateClientDnsEvidenceRows, appFamilySummary, clientSiteEvidence, dashboardSiteAnalytics,
  isPseudoDestinationValue, measuredDestinations, normalizedRouteValue,
} from "../lib/accounting/site-evidence.mjs";

function lane(destination, bytes, extra = {}) {
  return {
    client_key: "fixture", destination_key: destination, traffic_class: "client",
    confidence: "observed", route: "Direct", bytes, direct_bytes: bytes, ...extra,
  };
}

test("site summaries preserve the distinction between volume, measured destinations and catalog matches", () => {
  const host = "a.googlevideo.com";
  const lanes = [
    lane(host, 40),
    lane(host, 10, { route: "VPS", via_vps_bytes: 10, direct_bytes: 0 }),
    lane("unknown.example.invalid", 20),
    lane("198.51.100.10", 50),
  ];
  const queries = [{ domain: host, count: 6 }, { domain: "zoom.us", count: 200 }];
  const { rows, sampledBytes } = measuredDestinations(lanes);
  assert.equal(sampledBytes, 120);
  assert.equal(rows.reduce((sum, row) => sum + row.factual_bytes, 0), 70);
  const sites = clientSiteEvidence(lanes, queries, { targetBytes: 150 });
  const apps = appFamilySummary(sites.values());
  assert.equal(apps.totalBytes, 150);
  assert.equal(apps.namedBytes, 50);
  assert.deepEqual(apps.rows.map(row => [row.app_family, row.bytes, row.dns_queries, row.residual_bytes]), [
    ["Other / uncategorized", 80, 0, 80], ["YouTube", 50, 6, 0], ["Other / uncategorized", 20, 0, 0],
  ]);
  assert.equal(apps.rows[1].route, "Mixed");
  assert.equal(apps.rows[1].direct_bytes, 40);
  assert.equal(apps.rows[1].via_vps_bytes, 10);
  assert.equal(appFamilySummary(clientSiteEvidence(lanes, [])).namedBytes, apps.namedBytes);
});

test("Dashboard fallback and Apps consume complete site streams before ranking", () => {
  function* sites() {
    yield* clientSiteEvidence([lane("zoom.us", 100)], []);
    for (let i = 0; i < 5050; i++) {
      yield* clientSiteEvidence([lane(i % 2 + ".googlevideo.com", 1)], []);
    }
    yield* clientSiteEvidence([lane("service.example.invalid", 500, { traffic_class: "service_background" })],
      [], { includeService: true });
  }
  const apps = appFamilySummary(sites());
  assert.equal(apps.totalBytes, 5650);
  assert.equal(apps.namedBytes, 5150);
  assert.equal(apps.rows[0].bytes, 5050);
  const dashboard = dashboardSiteAnalytics(sites(), 1);
  assert.deepEqual(dashboard.topAppFamilies.map(row => [row.app_family, row.bytes]), [["YouTube", 5050]]);
  assert.equal(dashboard.topDestinations[0].bytes, 2525);
  assert.equal(dashboard.serviceBackgroundTraffic[0].bytes, 500);
});

test("DNS aliases, mixed routes and repeated queries contribute only interest", () => {
  const latest = "2026-03-16T10:01:00.000Z";
  const dns = aggregateClientDnsEvidenceRows([
    { domain: "Zoom.us", query_count: 7, traffic_class: "client", route: "direct", catalog_status: "known" },
    { qname: "zoom.us", total: 3, traffic_class: "personal_cloud", route: "VPS", catalog_status: "new",
      updated_at_utc: latest, confidence: "exact", client_key: "fixture", client: "test", device_key: "test" },
    { query: "b.example.invalid", rows: 0 },
    { destination: "a.example.invalid" },
    { dns_qname: "n/a", count: 100 },
  ]);
  assert.deepEqual(dns.map(row => [row.domain, row.count, row.route]), [
    ["Zoom.us", 10, "Mixed"], ["a.example.invalid", 1, "Unknown"], ["b.example.invalid", 1, "Unknown"],
  ]);
  assert.equal(dns[0].latest, latest);
  assert.equal(dns[0].traffic_class, "mixed");
  assert.equal(dns[0].catalog_status, "mixed");
  assert.equal(dns[0].client_key, "fixture");
  const sites = clientSiteEvidence([lane("zoom.us", 5, { dns_status: "linked" })],
    [...dns, {}, { dns_qname: "198.51.100.10" }], { includeService: true });
  assert.deepEqual(sites.map(row => [row.bytes, row.dns_queries, row.app_source]), [[5, 10, "dns_linked"]]);
});

test("internal labels, coarse attribution and estimated traffic stay separate from observed names", () => {
  assert.deepEqual([undefined, "Mixed", "unknown"].map(normalizedRouteValue), ["Unknown", "Mixed", "Unknown"]);
  assert.ok(["", "unknown", "test ingress", "test ingress flow", "test relay"].every(isPseudoDestinationValue));
  const lanes = [
    lane("Home Reality ingress", 100), lane("other ingress", 90, { destination_label: "other ingress" }),
    lane("198.51.100.10", 50, { dns_category: "media_delivery" }),
    lane("198.51.100.11", 60, { provider: "Example Hosting" }),
    lane("zoom.us", 40, { channel: "Home Reality", confidence: "estimated" }),
    lane("example.invalid", 4, { client_key: "mobile-source-1" }),
    lane("example.invalid", 5, { confidence: "unknown" }),
  ];
  const sites = clientSiteEvidence(lanes, [{ domain: "zoom.us", count: 20 }]);
  assert.deepEqual(sites.slice(0, 3).map(row => [row.attribution_source, row.bytes, row.dns_queries]), [
    ["provider_hint", 60, 0], ["category_hint", 50, 0], ["byte_exact", 40, 0],
  ]);
  assert.equal(sites[2].inferred_bytes, 40);
  assert.equal(measuredDestinations(lanes).sampledBytes, 110);
  assert.deepEqual(dashboardSiteAnalytics(sites).topAppFamilies, []);
});

test("Dashboard merges routes and breaks volume ties by sessions", () => {
  const host = "a.googlevideo.com";
  const rows = [
    { destination: host, domain: host, bytes: 5, client_label: "first", route: "VPS", flows: 2 },
    { destination: host, domain: host, total_bytes: 5, client: "second", route: "Direct", flows: 1 },
    { destination: "zoom.us", domain: "zoom.us", bytes: 10, unknown_bytes: 10 },
    { destination: "service.invalid", traffic_class: "service_background", bytes: 0 },
    { destination: "service.invalid", traffic_class: "service_background", accounting_bucket: true, bytes: 1 },
    { destination: "Example service", traffic_class: "service_background", bytes: 3 },
    { destination: "unknown", traffic_class: "service_background", bytes: 4 },
    { destination: "dns.invalid", traffic_class: "service_background", client_key: "mobile-source-1", bytes: 2 },
  ];
  const { topDestinations, serviceBackgroundTraffic } = dashboardSiteAnalytics(rows);
  assert.deepEqual(topDestinations.map(row => [row.label, row.route, row.connections]),
    [[host, "Mixed", 3], ["zoom.us", "Unknown", 0]]);
  assert.equal(topDestinations[0].viaVpsBytes, 5);
  assert.equal(topDestinations[0].directBytes, 5);
  assert.equal(topDestinations[1].unknownBytes, 10);
  assert.match(topDestinations[0].detail, /2 clients/);
  assert.deepEqual(serviceBackgroundTraffic.map(row => row.label), ["Example service"]);
});
