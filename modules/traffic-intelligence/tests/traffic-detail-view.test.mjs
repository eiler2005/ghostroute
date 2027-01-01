import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadClientTrafficIntelligence, loadTrafficTypes } from "../lib/accounting/traffic-types.mjs";

const now = Date.parse("2026-01-02T03:04:05.000Z");
const ago = minutes => new Date(now - minutes * 60_000).toISOString();
const counts = (high = 0, medium = 0, low = 0, unknown = 0) => ({ high, medium, low, unknown });
const clientKey = "fixture-client-a";
const secondKey = "fixture-client-b";
const observedIp = "192.0.2.45";
const displayLabel = "Fixture display label";
const privateMarker = "private-fixture.example.invalid";
const digest = key => createHash("sha256").update(key).digest("hex");

function fixture() {
  const windowStart = ago(40);
  const windowEnd = ago(4);
  return {
    diagnosticOnly: true, generatedAt: ago(2), processedAt: ago(1), status: "below_minimum",
    polls: 6, reasons: ["poll_gap", privateMarker],
    coverage: {
      firstSampleUtc: windowStart, lastSampleUtc: windowEnd, flowBytes: 1000,
      destinations: { identifiedBytes: 600 }, applications: { identifiedCatalogBytes: 450 },
      trafficTypes: {
        typedBytes: 500, tentativeBytes: 120, unknownBytes: 380,
        byConfidence: counts(300, 200, 120, 380),
        byType: {
          video_streaming: counts(300), messenger: counts(0, 200),
          possible_p2p_video: counts(0, 0, 120), unknown: counts(0, 0, 0, 380),
        },
      },
    },
    intelligence: {
      windowStart, windowEnd, flowBytes: 1000, downloadBytes: 760, uploadBytes: 240,
      namedBytes: 600, appBytes: 450, typedBytes: 500, consensusBytes: 50, udpHttpsBytes: 160,
      catalogAt: ago(60),
      networks: [{ key: "google", downloadBytes: 140, uploadBytes: 40 }],
      fullVps: { flowBytes: 300, udpBytes: 180, identifiedBytes: 100, unidentifiedUdpBytes: 120 },
      collector: {
        slots: 9, complete: 6, skipped: 2, missing: 1,
        reasons: { memory: 1, [privateMarker]: 1 },
      },
    },
  };
}

function clientFixture(report) {
  return {
    windowStart: report.intelligence.windowStart, windowEnd: report.intelligence.windowEnd,
    flowBytes: 250, downloadBytes: 200, uploadBytes: 50,
    namedBytes: 100, appBytes: 90, typedBytes: 100, consensusBytes: 10, udpHttpsBytes: 100,
    catalogAt: report.intelligence.catalogAt,
    networks: [{ key: "google", downloadBytes: 60, uploadBytes: 20 }],
    types: [{ key: "video_streaming", bytes: 100, confidence: "high" }],
  };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "traffic-detail-view-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reports = join(dir, "traffic-types");
  mkdirSync(reports);
  const put = (file, value) => writeFileSync(join(reports, file + ".json"), JSON.stringify(value), { mode: 0o600 });
  const putClients = (generatedAt, clients) =>
    put("clients", { generatedAt, clients: Object.fromEntries(clients.map(([key, row]) => [digest(key), row])) });
  return {
    put, putClients,
    writeRegistry: (clients, file = "device-attribution.json") =>
      writeFileSync(join(dir, file), JSON.stringify({ clients }), { mode: 0o600 }),
    registryFile: join(dir, "device-attribution.json"),
    clientFile: join(reports, "clients.json"),
    latest: (at = now) => loadTrafficTypes(dir, at),
    client: (key = clientKey, at = now) => loadClientTrafficIntelligence(dir, { clientKey: key }, at),
  };
}

test("v1 keeps its coverage denominators and v2 uses the same flow basis", t => {
  const { put, latest, client, putClients } = workspace(t);
  const { intelligence, ...legacy } = fixture();
  put("latest", legacy);
  assert.equal(latest().report.intelligence, null);
  const shares = { named: 0.6, app: 0.75, typed: 0.5, p2p: 0.12, unknown: 0.38, appTotal: 0.45, tentative: 0.12, transfers: 0 };
  assert.deepEqual(latest().report.shares, shares);
  assert.equal(latest().report.rows.find(row => row.key === "video_streaming").share, 0.3);
  put("latest", { ...legacy, intelligence });
  const report = latest().report;
  assert.deepEqual(report.shares, shares);
  assert.deepEqual(report.intelligence.shares, { named: 0.6, app: 0.75, typed: 0.5, network: 0.18 });
  assert.equal(report.intelligence.unknownAppBytes, 500);
  assert.equal(report.intelligence.unresolvedBytes, 220);
  assert.deepEqual(report.intelligence.networks[0], {
    key: "google", label: "Google services", bytes: 180, uploadBytes: 40, downloadBytes: 140,
    confidence: "high", share: 0.18,
  });
  const row = clientFixture({ intelligence });
  putClients(legacy.generatedAt, [[clientKey, row]]);
  assert.deepEqual(client().shares, { named: 0.4, app: 0.9, typed: 0.4, network: 0.32 });
  assert.equal(client().unknownAppBytes, 150);
  assert.equal(client().types[0].share, 0.4);
  assert.equal(JSON.stringify(report).includes(digest(clientKey)), false);
});

test("home video uses only fresh, reconciled low-confidence directions with no client identifiers", t => {
  const { put, latest } = workspace(t);
  const raw = fixture();
  raw.polls = 9;
  raw.reasons = [];
  const summary = { confidence: "low", bytes: 120, upBytes: 70, downBytes: 50 };
  raw.coverage.possibleP2pVideo = { ...summary, clientPolls: 1, privateMarker };
  put("latest", raw);
  const expected = { ...summary, share: 0.12, windowEnd: raw.coverage.lastSampleUtc };
  assert.deepEqual(latest().recentVideo, expected);
  assert.equal(latest().report.appBytes, 450);
  assert.equal(latest().report.namedBytes, 600);
  assert.equal(latest(now + 7 * 60_000).recentVideo, null);
  for (const bad of [null, { confidence: "high" }, { upBytes: 71 }, { upBytes: -1, downBytes: 121 },
    { bytes: 130, upBytes: 80 }, { clientPolls: 0 }, { upBytes: 70.5, downBytes: 49.5 }]) {
    put("latest", { ...raw, coverage: { ...raw.coverage,
      possibleP2pVideo: bad && { ...raw.coverage.possibleP2pVideo, ...bad } } });
    assert.equal(latest().recentVideo, null);
    assert.equal(latest().report.appBytes, 450);
  }
  put("latest", { ...raw, polls: 8 });
  assert.equal(latest().recentVideo, null);
  for (const reasons of [null, ["poll_gap"], ["stale_or_future"], ["poll_limit"], ["unknown"]]) {
    put("latest", { ...raw, reasons });
    assert.equal(latest().recentVideo, null);
  }
  put("latest", { ...raw, reasons: ["low_volume"], status: "insufficient" });
  assert.deepEqual(latest().recentVideo, expected);
  put("latest", { ...raw, intelligence: { ...raw.intelligence, release: { quality: { integrity: "invalid" } } } });
  assert.equal(latest().recentVideo, null);
  put("latest", raw);
  put("watch-state", { failure: "timeout" });
  assert.equal(latest().recentVideo, null);
});

test("the named partition uses H, excludes consensus, and never distributes shared bytes to clients", t => {
  const { put, putClients, client, latest } = workspace(t);
  const sample = fixture();
  const gaps = { providerBytes: 90, backgroundBytes: 45, gapBytes: 15, privateName: privateMarker };
  sample.intelligence.catalogGaps = gaps;
  put("latest", sample);
  const report = latest().report;
  assert.deepEqual(report.intelligence.namedTraffic, {
    apps: { bytes: 450, share: 0.75 }, shared: { bytes: 90, share: 0.15 },
    background: { bytes: 45, share: 0.075 }, other: { bytes: 15, share: 0.025 },
  });
  assert.equal(report.shares.app, 0.75);
  assert.equal(report.shares.named, 0.6);
  assert.equal(report.intelligence.unknownAppBytes, 500);
  assert.ok(!JSON.stringify(report).includes(privateMarker));
  putClients(sample.generatedAt, [[clientKey, { ...clientFixture(sample),
    catalogGaps: { providerBytes: 10, backgroundBytes: 0, gapBytes: 0 } }]]);
  assert.equal(client().namedTraffic, null);
});

test("missing, unbalanced or invalid gaps hide just the partition and zero names have no percentages", t => {
  const { put, latest } = workspace(t);
  const sample = fixture();
  const valid = { providerBytes: 150, backgroundBytes: 0, gapBytes: 0 };
  for (const gaps of [undefined, null, [], {}, { ...valid, providerBytes: "150" },
    { ...valid, gapBytes: 1 }, { ...valid, providerBytes: 149 }, { ...valid, backgroundBytes: -1, gapBytes: 1 },
    { ...valid, providerBytes: 149.5, gapBytes: 0.5 }, { ...valid, providerBytes: 2 ** 53 }]) {
    sample.intelligence.catalogGaps = gaps;
    put("latest", sample);
    const report = latest().report;
    assert.equal(report.intelligence.namedTraffic, null);
    assert.equal(report.shares.app, 0.75);
  }
  sample.intelligence.catalogGaps = valid;
  put("latest", sample);
  assert.deepEqual(latest().report.intelligence.namedTraffic.background, { bytes: 0, share: 0 });
  valid.providerBytes = sample.intelligence.namedBytes = sample.intelligence.appBytes = 0;
  sample.coverage.destinations.identifiedBytes = sample.coverage.applications.identifiedCatalogBytes = 0;
  sample.intelligence.fullVps = null;
  put("latest", sample);
  assert.equal(latest().report.intelligence.namedTraffic, null);
  assert.equal(latest().report.shares.app, null);
});

test("UDP services are a network-only estimate with safe totals and no effect on verified coverage", t => {
  const { put, putClients, client, latest } = workspace(t);
  const base = fixture(), data = base.intelligence;
  put("latest", base);
  const before = latest().report;
  assert.equal(before.intelligence.udpServices, null);
  const cell = (samples, upBytes, downBytes) => ({ samples, bytes: upBytes + downBytes, upBytes, downBytes });
  const valid = { diagnosticOnly: true, available: true, status: "ok", confidence: "medium",
    all: cell(2, 25, 55), unknown: cell(1, 0, 60), ambiguous: cell(0, 0, 0),
    byService: { zoom: { ...cell(1, 15, 25), label: privateMarker }, teams: cell(1, 10, 30) } };
  data.udpServices = valid;
  put("latest", base);
  const after = latest().report;
  assert.deepEqual(after.intelligence.udpServices, { confidence: "medium", all: { bytes: 80 },
    byService: { zoom: { bytes: 40 }, teams: { bytes: 40 } }, unknown: { bytes: 60 }, ambiguous: { bytes: 0 } });
  assert.deepEqual(after.shares, before.shares);
  assert.deepEqual(after.rows, before.rows);
  putClients(base.generatedAt, [[clientKey, { ...clientFixture(base), udpServices: valid }]]);
  assert.equal(client().udpServices, null);
  for (const delta of [{ confidence: "high" }, { available: false }, { diagnosticOnly: false }, { status: "catalog_stale" },
    { all: cell(1, 25, 55) }, { all: cell(2, 26, 54) }, { unknown: cell(1, 0, 321) },
    { unknown: cell(1, 216, 0) }, { ambiguous: cell(1, 10, 0) }, { unknown: cell(-1, 0, 0) },
    { unknown: cell(0, 0, 1) }, { unknown: { ...cell(1, 0, 10), bytes: 9 } }, { byService: {} }]) {
    data.udpServices = { ...valid, ...delta };
    put("latest", base);
    assert.deepEqual(latest().report, before);
  }
});

test("the app ratio stays unavailable until there are named bytes", t => {
  const { put, latest } = workspace(t);
  const legacy = fixture();
  delete legacy.intelligence;
  legacy.coverage.destinations.identifiedBytes = 0;
  legacy.coverage.applications.identifiedCatalogBytes = 0;
  put("latest", legacy);
  assert.equal(latest().report.shares.named, 0);
  assert.equal(latest().report.shares.app, null);
  legacy.coverage = {
    ...legacy.coverage, flowBytes: 0, firstSampleUtc: null, lastSampleUtc: null,
    trafficTypes: { typedBytes: 0, tentativeBytes: 0, unknownBytes: 0, byConfidence: counts(), byType: {} },
  };
  put("latest", legacy);
  const empty = latest();
  assert.equal(empty.status, "waiting");
  assert.deepEqual(empty.report.shares, { named: null, app: null, typed: null, p2p: null, unknown: null, appTotal: null, tentative: null, transfers: null });
  legacy.intelligence = { collector: fixture().intelligence.collector };
  put("latest", legacy);
  assert.equal(latest().report.collector.missing, 1);
  assert.equal(latest().report.intelligence, null);
});

test("the private view follows an exact digest or one unambiguous registered network alias", t => {
  const { put, putClients, client, writeRegistry } = workspace(t);
  const report = fixture();
  const row = clientFixture(report);
  put("latest", report);
  putClients(report.generatedAt, [[clientKey, row]]);
  assert.equal(client().flowBytes, 250);
  assert.equal(client(secondKey), null);
  assert.equal(client(clientKey.toUpperCase()), null);
  assert.equal(client(""), null);
  putClients(report.generatedAt, [[displayLabel, row]]);
  writeRegistry({ [clientKey]: { label: displayLabel, ip_aliases: [observedIp] } });
  assert.equal(client(), null);
  putClients(report.generatedAt, [[observedIp, row]]);
  assert.equal(client().flowBytes, 250);
  putClients(report.generatedAt, [[clientKey, row], [observedIp, row]]);
  assert.equal(client(), null);
  putClients(report.generatedAt, [[observedIp, row]]);
  writeRegistry({
    [clientKey]: { label: displayLabel, ip_aliases: [observedIp] },
    [secondKey]: { ip_aliases: [observedIp] },
  });
  assert.equal(client(), null);
  assert.equal(client(secondKey), null);
});

test("every registered IP claim can veto a digest, including a direct IP key", t => {
  const { put, putClients, client, writeRegistry } = workspace(t);
  const report = fixture();
  const row = clientFixture(report);
  put("latest", report);
  putClients(report.generatedAt, [[observedIp, row]]);
  assert.equal(client(observedIp).flowBytes, 250);
  const owner = { ip_aliases: [observedIp], observed_ids: { dhcp: [observedIp] } };
  writeRegistry({ [clientKey]: owner });
  assert.equal(client().flowBytes, 250);
  assert.equal(client(observedIp), null);
  for (const other of [
    { aliases: [observedIp] },
    { observedIds: { active: [observedIp] } },
    { ip_aliases: ["192.0.2.1"], ip: observedIp },
    { mac_aliases: [observedIp] },
  ]) {
    writeRegistry({ [secondKey]: other, [clientKey]: owner });
    assert.equal(client(), null);
    assert.equal(client(secondKey), null);
    assert.equal(client(observedIp), null);
  }
  writeRegistry({ [clientKey]: owner });
  writeRegistry({ [secondKey]: { aliases: [observedIp] } }, "device-attribution.local.json");
  assert.equal(client(), null);
  writeRegistry({ [observedIp]: { label: displayLabel } }, "device-attribution.local.json");
  assert.equal(client(), null);
  assert.equal(client(observedIp), null);
  writeRegistry({}, "device-attribution.local.json");
  writeRegistry({ [observedIp]: { label: displayLabel } });
  assert.equal(client(observedIp).flowBytes, 250);
  writeRegistry({ [clientKey]: owner, [secondKey]: { aliases: [observedIp] } });
  putClients(report.generatedAt, [[observedIp, row], [clientKey, row]]);
  assert.equal(client().flowBytes, 250);
  assert.equal(client(observedIp), null);
});

test("the private view handles equivalent IP spellings and bounds registry input", t => {
  const { put, putClients, client, writeRegistry, registryFile } = workspace(t);
  const report = fixture();
  const row = clientFixture(report);
  const ipv6 = "2001:db8::1";
  put("latest", report);
  putClients(report.generatedAt, [[ipv6, row], [observedIp, row]]);
  writeRegistry({ [clientKey]: { aliases: [ipv6] } });
  assert.equal(client().flowBytes, 250);
  writeRegistry({ [clientKey]: { aliases: [ipv6] }, [secondKey]: { ip_aliases: ["2001:0db8:0:0::1"] } });
  assert.equal(client(), null);
  assert.equal(client(ipv6), null);
  truncateSync(registryFile, 512 * 1024 + 1);
  assert.equal(client(observedIp), null);
  writeRegistry({});
  assert.equal(client(observedIp).flowBytes, 250);
});

test("stale, oversized, malformed and nonregular private reports stay outside the view", t => {
  const { put, putClients, clientFile, client, latest } = workspace(t);
  const report = fixture();
  const row = clientFixture(report);
  put("latest", report);
  assert.equal(client(), null);
  putClients(ago(3), [[clientKey, row]]);
  assert.equal(client(), null);
  putClients(report.generatedAt, [[clientKey, row]]);
  assert.equal(client().flowBytes, 250);
  assert.equal(client(clientKey, now + 46 * 60_000), null);
  const tooMany = Array.from({ length: 256 }, (_, i) => ["fixture-client-" + i, {}]);
  putClients(report.generatedAt, [[clientKey, row], ...tooMany]);
  assert.equal(client(), null);
  truncateSync(clientFile, 512 * 1024 + 1);
  assert.equal(client(), null);
  writeFileSync(clientFile, "{");
  assert.equal(client(), null);
  rmSync(clientFile);
  mkdirSync(clientFile);
  assert.equal(client(), null);
  rmSync(clientFile, { recursive: true });
  put("linked", { generatedAt: report.generatedAt, clients: { [digest(clientKey)]: row } });
  symlinkSync("linked.json", clientFile);
  assert.equal(client(), null);
  assert.equal(latest().status, "current");
});

test("collector counts survive skipped and missing observations with allowlisted reason labels", t => {
  const { put, latest, putClients, client } = workspace(t);
  const report = fixture();
  put("latest", report);
  putClients(report.generatedAt, [[clientKey, clientFixture(report)]]);
  const model = latest();
  assert.equal(model.status, "current");
  assert.equal(model.report.polls, 6);
  assert.deepEqual(model.report.intelligence.collector, {
    slots: 9, complete: 6, skipped: 2, missing: 1,
    reasons: [{ label: "Memory pressure", count: 1 }, { label: "Other guard or reader failure", count: 1 }],
  });
  assert.equal(JSON.stringify(model).includes(privateMarker), false);
  put("watch-state", { failure: "timeout" });
  assert.equal(latest().status, "source-problem");
  assert.equal(latest().report.intelligence.collector.skipped, 2);
  assert.equal(client(), null);
  put("watch-state", { failure: privateMarker });
  assert.equal(latest().problem, "The snapshot source is unavailable.");
});

test("a missing or invalid catalog suppresses coverage while unknown group keys fail validation", t => {
  const { put, latest } = workspace(t);
  const report = fixture();
  report.intelligence.networks = [];
  for (const catalogAt of [null, undefined, ago(8 * 1440), ago(-10), "2026-02-31T02:00:00Z", privateMarker]) {
    put("latest", { ...report, intelligence: { ...report.intelligence, catalogAt } });
    const detail = latest().report.intelligence;
    assert.equal(detail.catalogAvailable, false);
    assert.equal(detail.shares.network, null);
    assert.equal(detail.unknownAppBytes, 500);
  }
  report.intelligence.networks = [{ key: privateMarker, downloadBytes: 50, uploadBytes: 30 }];
  put("latest", report);
  assert.equal(latest().report.intelligence, null);
  assert.equal(JSON.stringify(latest()).includes(privateMarker), false);
});

test("contradictory newer projections disappear and a corrected pair returns", t => {
  const { put, putClients, latest, client } = workspace(t);
  const valid = fixture();
  const row = clientFixture(valid);
  put("latest", valid);
  putClients(valid.generatedAt, [[clientKey, row]]);
  assert.equal(client().flowBytes, 250);
  for (const invalid of [
    { uploadBytes: 241 },
    { namedBytes: 601 },
    { udpHttpsBytes: 401 },
    { consensusBytes: 401 },
    { networks: [{ key: "google", downloadBytes: 320, uploadBytes: 100 }] },
    { fullVps: { flowBytes: 300, udpBytes: 180, identifiedBytes: 100, unidentifiedUdpBytes: 40 } },
    { collector: { ...valid.intelligence.collector, missing: 0 } },
  ]) {
    put("latest", { ...valid, generatedAt: ago(1), intelligence: { ...valid.intelligence, ...invalid } });
    const model = latest();
    assert.equal(model.status, "current");
    assert.equal(model.report.intelligence, null);
    assert.equal(model.report.shares.named, 0.6);
    assert.equal(client(), null);
  }
  put("latest", { ...valid, generatedAt: ago(1) });
  assert.equal(client(), null);
  for (const invalid of [
    { windowEnd: ago(5) },
    { catalogAt: ago(61) },
    { consensusBytes: 51 },
    { udpHttpsBytes: 50, networks: [{ key: "meta", downloadBytes: 50, uploadBytes: 0 }] },
    { types: [{ key: "video_streaming", bytes: 100, confidence: "medium" }] },
    { fullVps: { flowBytes: 245, udpBytes: 190, identifiedBytes: 100, unidentifiedUdpBytes: 95 } },
    { flowBytes: 1100, downloadBytes: 1050 },
    { types: [{ key: "video_streaming", bytes: 101, confidence: "medium" }] },
  ]) {
    putClients(ago(1), [[clientKey, { ...row, ...invalid }]]);
    assert.equal(client(), null);
  }
  putClients(ago(1), [[clientKey, row]]);
  assert.equal(client().flowBytes, 250);
});

test("per-client p2p confidences stay distinct and high p2p_transfer is rejected", t => {
  const { put, putClients, client, latest } = workspace(t);
  const base = fixture();
  base.coverage.trafficTypes.byType = {
    video_streaming: counts(300), messenger: counts(0, 100),
    p2p_transfer: counts(0, 100), peer_candidate: counts(0, 0, 50),
    possible_p2p_video: counts(0, 0, 70), unknown: counts(0, 0, 0, 380),
  };
  put("latest", base);
  assert.equal(latest().report.typedBytes, 500);
  assert.equal(latest().report.possiblePeerBytes, 50);
  const row = clientFixture(base);
  row.types = [
    { key: "video_streaming", bytes: 60, confidence: "high" },
    { key: "p2p_transfer", bytes: 40, confidence: "medium" },
    { key: "peer_candidate", bytes: 25, confidence: "low" },
    { key: "possible_p2p_video", bytes: 15, confidence: "low" },
  ];
  putClients(base.generatedAt, [[clientKey, row]]);
  const view = client();
  assert.deepEqual(view.types.map(({ key, bytes }) => [key, bytes]), [
    ["video_streaming:high", 60], ["p2p_transfer:medium", 40],
    ["peer_candidate:low", 25], ["possible_p2p_video:low", 15],
  ]);
  assert.equal(view.typedBytes, 100);
  assert.equal(client(secondKey), null);
  row.types[1].confidence = "high";
  putClients(base.generatedAt, [[clientKey, row]]);
  assert.equal(client(), null);
});
