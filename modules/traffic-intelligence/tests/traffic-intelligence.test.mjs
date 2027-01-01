import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadTrafficTypes } from "../lib/accounting/traffic-types.mjs";

const now = Date.parse("2026-01-02T03:04:05.000Z");
const time = minutesAgo => new Date(now - minutesAgo * 60_000).toISOString();
const counts = (high = 0, medium = 0, low = 0, unknown = 0) => ({ high, medium, low, unknown });
const marker = "private-fixture.example.invalid";

function fixture() {
  return {
    diagnosticOnly: true, status: "below_minimum", generatedAt: time(2), processedAt: time(1), polls: 9, reasons: [],
    coverage: { firstSampleUtc: time(44), lastSampleUtc: time(4), flowBytes: 100,
      destinations: { identifiedBytes: 60 }, applications: { identifiedCatalogBytes: 45 },
      trafficTypes: { typedBytes: 48, tentativeBytes: 12, unknownBytes: 40, byConfidence: counts(30, 18, 12, 40),
        byType: { video_streaming: counts(30), [marker]: counts(0, 18),
          possible_p2p_video: counts(0, 0, 12), unknown: counts(0, 0, 0, 40) } } },
  };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "traffic-intelligence-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const aggregate = join(dir, "traffic-types");
  mkdirSync(aggregate);
  const put = (name, value) => writeFileSync(join(aggregate, `${name}.json`), JSON.stringify(value));
  const read = () => loadTrafficTypes(dir, now);
  return { put, read, aggregate };
}

test("the public model returns only checked times, counters and fixed type labels", t => {
  const { put, read } = workspace(t);
  assert.equal(read().status, "waiting");
  put("latest", fixture());
  const model = read();
  assert.equal(model.status, "current");
  assert.deepEqual([model.report.namedBytes, model.report.appBytes, model.report.typedBytes,
    model.report.p2pBytes, model.report.unknownBytes], [60, 45, 48, 12, 40]);
  assert.deepEqual(model.report.rows.map(row => row.label),
    ["Unknown type", "Video streaming", "Other types", "Possible P2P video"]);
  assert.equal(JSON.stringify(model).includes(marker), false);
  assert.equal(JSON.stringify(model).includes("below_minimum"), false);
});

test("observation freshness and quality are independent of collector refreshes and errors", t => {
  const { put, read } = workspace(t);
  const report = fixture();
  report.coverage.lastSampleUtc = time(10);
  put("latest", report);
  assert.equal(read().observationDelayed, false);
  report.coverage.lastSampleUtc = new Date(Date.parse(time(10)) - 1).toISOString();
  put("latest", report);
  assert.equal(read().observationDelayed, true);
  assert.equal(read().status, "current");
  report.polls = 5;
  report.reasons = ["stale_or_future", "low_volume", marker];
  report.coverage.firstSampleUtc = time(90);
  report.coverage.lastSampleUtc = time(46);
  put("latest", report);
  const stale = read();
  assert.equal(stale.status, "stale");
  assert.equal(stale.report.polls, 5);
  assert.deepEqual(stale.report.notes, ["Sample times were outside the expected window.",
    "Measured volume was low.", "Observation window is incomplete."]);
  put("watch-state", { failure: "timeout", version: marker, at: marker });
  const failed = read();
  assert.equal(failed.status, "source-problem");
  assert.equal(failed.stale, true);
  assert.equal(failed.problem, "Snapshot processing timed out.");
  assert.deepEqual(failed.report, stale.report);
  assert.equal(JSON.stringify(failed).includes(marker), false);
});

test("malformed reports, links and oversized inputs become generic source problems", t => {
  const { put, read, aggregate } = workspace(t);
  for (const corrupt of [
    report => { report.processedAt = marker; },
    report => { report.generatedAt = time(-1); },
    report => { report.coverage.firstSampleUtc = "2026-02-31T00:00:00Z"; },
    report => { report.coverage.trafficTypes.byType.unknown.unknown++; },
    report => { report.coverage.trafficTypes.byType.possible_p2p_video = counts(0, 12); },
    report => { report.diagnosticOnly = false; },
  ]) {
    const report = fixture();
    corrupt(report);
    put("latest", report);
    assert.equal(read().status, "source-problem");
    assert.equal(read().report, null);
    assert.equal(JSON.stringify(read()).includes(marker), false);
  }
  const latest = join(aggregate, "latest.json");
  truncateSync(latest, 64 * 1024 + 1);
  assert.equal(read().status, "source-problem");
  rmSync(latest);
  put("another", fixture());
  symlinkSync(join(aggregate, "another.json"), latest);
  assert.equal(read().status, "source-problem");
});

test("the possible P2P estimate fits entirely inside the bytes without a verified name", t => {
  const { put, read } = workspace(t);
  const report = fixture();
  report.coverage.destinations.identifiedBytes = 88;
  put("latest", report);
  assert.equal(read().report.p2pBytes, 12);
  report.coverage.destinations.identifiedBytes++;
  put("latest", report);
  assert.equal(read().status, "source-problem");
  assert.equal(read().report, null);
});

test("p2p_transfer shifts unknown bytes to medium without touching identity coverage", t => {
  const { put, read } = workspace(t);
  const report = fixture();
  const types = report.coverage.trafficTypes;
  types.byType.p2p_transfer = counts(0, 16);
  types.byType.unknown = counts(0, 0, 0, 24);
  types.byConfidence = counts(30, 34, 12, 24);
  types.typedBytes = 64;
  types.unknownBytes = 24;
  put("latest", report);
  const model = read();
  assert.equal(model.status, "current");
  assert.ok(model.report.rows.some(row => row.label === "P2P / Torrents"));
  assert.equal(model.report.shares.typed, 0.64);
  assert.deepEqual([model.report.typedBytes, model.report.unknownBytes, model.report.p2pBytes], [64, 24, 12]);
  assert.deepEqual([model.report.namedBytes, model.report.appBytes], [60, 45]);
  assert.equal(model.report.shares.transfers, 0.16);
  assert.equal(JSON.stringify(model).includes(marker), false);
});

test("p2p_transfer outside medium confidence yields a malformed report and no model report", t => {
  const { put, read } = workspace(t);
  for (const bad of [counts(16), counts(0, 0, 16), counts(0, 0, 0, 16)]) {
    const report = fixture();
    const types = report.coverage.trafficTypes;
    types.byType.p2p_transfer = bad;
    types.byType.unknown = counts(0, 0, 0, 24);
    types.byConfidence = counts(30 + bad.high, 18 + bad.medium, 12 + bad.low, 24 + bad.unknown);
    types.typedBytes = 48 + bad.high + bad.medium;
    types.tentativeBytes = 12 + bad.low;
    types.unknownBytes = 24 + bad.unknown;
    put("latest", report);
    assert.ok(!read().report);
  }
});

test("vpn_possible and bulk_download are accepted only as low confidence", t => {
  const { put, read } = workspace(t);
  for (const type of ["vpn_possible", "bulk_download"]) {
    const good = fixture();
    const gt = good.coverage.trafficTypes;
    gt.byType[type] = counts(0, 0, 16);
    gt.byType.unknown = counts(0, 0, 0, 24);
    gt.byConfidence = counts(30, 18, 28, 24);
    gt.tentativeBytes = 28;
    gt.unknownBytes = 24;
    put("latest", good);
    assert.ok(read().report);
    for (const bad of [counts(16), counts(0, 16), counts(0, 0, 0, 16)]) {
      const report = fixture();
      const types = report.coverage.trafficTypes;
      types.byType[type] = bad;
      types.byType.unknown = counts(0, 0, 0, 24);
      types.byConfidence = counts(30 + bad.high, 18 + bad.medium, 12 + bad.low, 24 + bad.unknown);
      types.typedBytes = 48 + bad.high + bad.medium;
      types.tentativeBytes = 12 + bad.low;
      types.unknownBytes = 24 + bad.unknown;
      put("latest", report);
      assert.ok(!read().report);
    }
  }
});

test("video_conferencing and software_download accept medium and high but reject low and unknown", t => {
  const { put, read } = workspace(t);
  for (const type of ["video_conferencing", "software_download"]) {
    for (const good of [counts(16), counts(0, 16)]) {
      const report = fixture();
      const types = report.coverage.trafficTypes;
      types.byType[type] = good;
      types.byType.unknown = counts(0, 0, 0, 24);
      types.byConfidence = counts(30 + good.high, 18 + good.medium, 12, 24);
      types.typedBytes = 64;
      types.unknownBytes = 24;
      put("latest", report);
      assert.ok(read().report);
    }
    for (const bad of [counts(0, 0, 16), counts(0, 0, 0, 16)]) {
      const report = fixture();
      const types = report.coverage.trafficTypes;
      types.byType[type] = bad;
      types.byType.unknown = counts(0, 0, 0, 24);
      types.byConfidence = counts(30, 18, 12 + bad.low, 24 + bad.unknown);
      types.tentativeBytes = 12 + bad.low;
      types.unknownBytes = 24 + bad.unknown;
      put("latest", report);
      assert.ok(!read().report);
    }
  }
});

test("unnamed P2P plus tentative bytes are capped by the unnamed share of measured volume", t => {
  const { put, read } = workspace(t);
  const build = p2p => {
    const report = fixture();
    const types = report.coverage.trafficTypes;
    types.byType.p2p_transfer = counts(0, p2p);
    types.byType.unknown = counts(0, 0, 0, 40 - p2p);
    types.byConfidence = counts(30, 18 + p2p, 12, 40 - p2p);
    types.typedBytes = 48 + p2p;
    types.unknownBytes = 40 - p2p;
    return report;
  };
  // Twelve of the forty unnamed bytes already belong to P2P video.
  put("latest", build(28));
  const atLimit = read();
  assert.equal(atLimit.status, "current");
  assert.equal(atLimit.report.transferBytes, 28);
  assert.ok(atLimit.report.p2pBytes + atLimit.report.transferBytes <= atLimit.report.flowBytes - atLimit.report.namedBytes);
  put("latest", build(29));
  assert.ok(!read().report);
});
