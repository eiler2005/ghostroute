import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { enrich } from "../modules/traffic-intelligence/lib/client-day.mjs";

const cli = fileURLToPath(new URL("../modules/traffic-intelligence/bin/pilot-summary.mjs", import.meta.url));
const at = "2026-01-01T10:00:00Z";
const revision = "abcd".repeat(10);
const args = ["--at", at, "--revision", revision];
const report = enrich({
  source: "conntrack", window_seconds: 86400, expected_intervals: 288, intervals: 3,
  observed_seconds: 900, event_intervals: 1, partial_event_intervals: 1, known_event_seconds: 417,
  age_seconds: 18, missing_counters: 12, rejected: { lease: 2 },
  measured_bytes: 100, unnamed_bytes: { event_gap: 15, udp_other: 5, shared: 10 },
  clients: [{ ip: "192.0.2.1", current: true, up: 20, down: 80, total: 100,
    names: [["flow_host", "youtu.be", 40], ["dns_answer", "private.invalid", 30]] }],
});

function run(input, argv = args) {
  const result = spawnSync(process.execPath, [cli, ...argv], { input: JSON.stringify(input), encoding: "utf8" });
  assert.doesNotMatch(result.stdout + result.stderr, /192\.0\.2|private\.invalid|youtu|hidden|clients/i);
  return result;
}

function reject(input, argv) {
  const result = run(input, argv);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
}

test("emit only one checked aggregate record even with extra private fields", () => {
  const result = run({ ...report, id: "hidden", coverage: { ...report.coverage, hostname: "hidden" } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n").length, 2);
  assert.deepEqual(JSON.parse(result.stdout), {
    diagnostic_only: true, at, revision, window_seconds: 86400, expected_intervals: 288, intervals: 3,
    observed_seconds: 900, event_intervals: 1, partial_event_intervals: 1, known_event_seconds: 417,
    age_seconds: 18, missing_counters: 12, rejected: { lease: 2 }, unnamed_bytes: report.unnamed_bytes,
    coverage: { bytes: 100, domain_bytes: 70, dns_bytes: 30, host_bytes: 40, app_bytes: 40,
      dns_pct: 30, domain_pct: 70, app_pct: 40 },
  });
});

test("anonymous journal checks app-only consensus without exporting candidate names", () => {
  const input = enrich({ ...report, clients: [{ ...report.clients[0],
    shared: [[["youtu.be", "youtube.com"], 10]] }] });
  const output = JSON.parse(run(input).stdout);
  assert.equal(output.coverage.app_with_consensus_bytes, 50);
  assert.equal(output.coverage.domain_bytes, 70);
  assert.equal(output.coverage.app_bytes, 40);
  reject({ ...input, coverage: { ...input.coverage, consensus_bytes: 11 } });
  reject({ ...input, clients: report.clients });
});

test("trial summaries admit only the fixed four-slot descriptor", () => {
  const first_slot = Date.parse(at) / 1000 - 1500;
  const trial = { first_slot, last_boundary: first_slot + 1200, expected_intervals: 4 };
  const result = run({ ...report, trial: { ...trial, extras: "hidden" } });
  assert.deepEqual(JSON.parse(result.stdout).trial, trial);
  for (const invalid of [{ expected_intervals: 3 }, { first_slot: first_slot + 1 },
    { first_slot: first_slot + 600, last_boundary: first_slot + 1800 }]) {
    reject({ ...report, trial: { ...trial, ...invalid } });
  }
  reject({ ...report, trial, intervals: 5 });
});

test("zero bytes and no measurement stay distinct, with undefined ratios null", () => {
  for (const measured_bytes of [null, 0]) {
    const empty = enrich({ ...report, measured_bytes, clients: [], rejected: {}, unnamed_bytes: {},
      missing_counters: 0, ...(measured_bytes === null && { intervals: 0, observed_seconds: 0,
        age_seconds: null, event_intervals: 0, partial_event_intervals: 0, known_event_seconds: 0 }) });
    const record = JSON.parse(run(empty).stdout);
    assert.equal(record.coverage.bytes, measured_bytes);
    assert.equal(record.coverage.domain_pct, null);
    assert.deepEqual(record.unnamed_bytes, measured_bytes === null ? null : {});
  }
});

test("reject malformed revisions, UTC timestamps, evidence, durations and unbalanced totals", () => {
  for (const argv of [[], ["--at", at], ["--revision", revision], ["--at", at, "--revision", "abcd"],
    ["--at", "2026-02-29T00:00:00Z", "--revision", revision], ["--at", at.slice(0, -1), "--revision", revision]]) {
    reject(report, argv);
  }
  for (const invalid of [{ intervals: 2 }, { observed_seconds: 991 }, { event_intervals: 3 },
    { age_seconds: -1 }, { known_event_seconds: 661 }, { measured_bytes: 101 }, { missing_counters: 0.1 },
    { unnamed_bytes: { hidden: 30 } }, { unnamed_bytes: { tcp: 31 } }, { rejected: { hidden: 1 } },
    { coverage: { ...report.coverage, app_bytes: 39 } },
    { clients: [{ ...report.clients[0], names: [["dns_answer", "https://private.invalid", 70]] }] }]) {
    reject({ ...report, ...invalid });
  }
});
