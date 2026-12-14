import assert from "node:assert/strict";
import test from "node:test";
import { flowAttribution } from "../src/lib/flow-attribution.mjs";
import { preparedEvidenceRankings } from "../src/lib/dashboard-analytics.mjs";

test("the app match among named bytes excludes apps found without a unique domain", () => {
  const rows = [
    { destination: "edge.zoom.us", bytes: 30, client_key: "a", client: "Tablet" },
    { destination: "edge.zoom.us", bytes: 10, client_key: "b", client: "Tablet",
      connection_host: "edge.zoom.us", destination_kind: "domain",
      destination_confidence: "connection_host", dns_status: "no_match" },
    { destination: "other.example.invalid", bytes: 10 },
    { destination: "192.0.2.1", dns_status: "shared", bytes: 35, app_evidence: {
      app_source: "dns_consensus", app_family: "Zoom", app_confidence: "medium", traffic_role: "client" } },
    { destination: "192.0.2.2", bytes: 15 },
  ];
  const { topDestinations, flowAttribution: coverage } = preparedEvidenceRankings(rows, 100);
  assert.equal(topDestinations[0].detail, "2 clients");
  assert.equal(coverage.domainShare, 0.5);
  assert.equal(coverage.namedAppShare, 0.8);
  assert.equal(coverage.appShare, 0.75);
  assert.equal(coverage.hostBytes, 10);
  assert.equal(coverage.appOnlyBytes, 35);
  assert.equal(coverage.unnamedBytes, 50);
  assert.equal(coverage.neitherBytes, 15);
});

test("absent or impossible partitions stay unavailable, including impossible intersections", () => {
  const valid = { sampledBytes: 100, domainBytes: 50, appBytes: 80, namedAppBytes: 40, hostBytes: 10 };
  for (const extra of [{sampledBytes:0}, {hostBytes:51}, {hostBytes:-1}, {domainBytes:101},
    {namedAppBytes:29}, {namedAppBytes:51}, {appBytes:39}, {namedAppBytes:undefined},
    {appBytes:1.2}, {sampledBytes:Number.MAX_SAFE_INTEGER+1}]) {
    assert.equal(flowAttribution({...valid, ...extra}), null);
  }
  const anonymous = flowAttribution({...valid, domainBytes:0, namedAppBytes:0, hostBytes:0});
  assert.equal(anonymous.domainShare, 0);
  assert.equal(anonymous.namedAppShare, null);
  assert.equal(anonymous.appShare, 0.8);
});

test("a stale label cannot upgrade app-only consensus or an unrelated connection host", () => {
  const rows = [
    { destination: "edge.zoom.us", bytes: 15, app_evidence: {
      app_source: "dns_consensus", app_family: "Zoom", app_confidence: "medium", traffic_role: "client" } },
    { destination: "edge.zoom.us", bytes: 25, connection_host: "other.example.invalid",
      destination_confidence: "connection_host", destination_kind: "domain", dns_status: "no_match" },
  ];
  const ranked = preparedEvidenceRankings(rows, 40);
  assert.deepEqual(ranked.topDestinations, []);
  assert.equal(ranked.flowAttribution.domainBytes, 0);
  assert.equal(ranked.flowAttribution.appOnlyBytes, 15);
  assert.equal(ranked.flowAttribution.neitherBytes, 25);
});

test("all domains contribute before the ranking is cut and an unknown service receives no app bytes", () => {
  const rows = Array.from({length: 7}, (_, i) => ({ destination: `edge${i}.zoom.us`, bytes: 10 }));
  rows.push({destination:"other.zoom.us", traffic_class:"service_background", bytes: 5});
  const ranked = preparedEvidenceRankings(rows, 100);
  assert.equal(ranked.topDestinations.length, 5);
  assert.equal(ranked.flowAttribution.domainBytes, 75);
  assert.equal(ranked.flowAttribution.namedAppBytes, 70);
  assert.equal(ranked.flowAttribution.namedAppShare, 70/75);
});
