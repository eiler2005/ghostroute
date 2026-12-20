import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadTrafficTypes } from "../src/lib/server/traffic-types.mjs";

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
