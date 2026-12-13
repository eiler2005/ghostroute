#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { bytes as count, enrich } from "../lib/client-day.mjs";

function reasons(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.includes(key)) throw new Error();
    count(value);
  }
  return input;
}

function summary(report, at, revision) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision) || /^0+$/.test(revision) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(at) ||
      new Date(at).toISOString() !== (at.length === 20 ? at.slice(0, -1) + ".000Z" : at)) throw new Error();

  const { window_seconds, expected_intervals, intervals, observed_seconds, age_seconds,
    event_intervals, partial_event_intervals, known_event_seconds, missing_counters } = report;
  const events = count(event_intervals) + count(partial_event_intervals);
  if (age_seconds !== null) count(age_seconds);
  if (report.diagnostic_only !== true || window_seconds !== 86400 || expected_intervals !== 288 ||
      count(intervals) > expected_intervals || events > intervals ||
      count(observed_seconds) < intervals || observed_seconds > Math.min(window_seconds, intervals * 330) ||
      count(known_event_seconds) > Math.min(observed_seconds, events * 330) ||
      (intervals > 0 && (age_seconds === null || age_seconds + observed_seconds > window_seconds)) ||
      (report.measured_bytes === null) !== (intervals === 0)) throw new Error();

  // Recheck the raw directions and labels with the same catalog as client-day.
  const { coverage } = enrich(report);
  for (const key of Object.keys(coverage)) {
    if (coverage[key] !== report.coverage[key]) throw new Error();
  }
  if (coverage.shared_candidate_bytes === undefined &&
      ["shared_candidate_bytes", "consensus_bytes", "app_with_consensus_bytes", "app_with_consensus_pct"]
        .some(key => key in report.coverage)) throw new Error();
  const rejected = reasons(report.rejected, ["lease", "ambiguous", "unpaired", "reset", "name_limit"]);
  const unnamed = reasons(report.unnamed_bytes, ["event_gap", "expired", "conflict", "shared",
    "name_limit", "tcp", "udp_443", "udp_other", "unclassified_history"]);
  const residual = Object.values(unnamed).reduce((a, b) => count(a + b), 0);
  if (residual + coverage.domain_bytes !== (coverage.bytes ?? 0)) throw new Error();

  let trial;
  if (report.trial !== undefined) {
    const { first_slot, last_boundary } = report.trial;
    if (count(first_slot) < 1_000_000_000 || last_boundary !== first_slot + 1200 ||
        last_boundary > Date.parse(at) / 1000 || report.trial.expected_intervals !== 4 ||
        intervals > 4 || observed_seconds > 1230) throw new Error();
    trial = { first_slot, last_boundary, expected_intervals: 4 };
  }
  return { diagnostic_only: true, at, revision, window_seconds, expected_intervals, intervals,
    ...(trial && { trial }),
    observed_seconds, age_seconds, event_intervals, partial_event_intervals, known_event_seconds,
    missing_counters: count(missing_counters), rejected, coverage, unnamed_bytes: intervals ? unnamed : null };
}

try {
  const { values: { at, revision } } = parseArgs({options: {
    at: {type: "string"}, revision: {type: "string"},
  }});
  console.log(JSON.stringify(summary(JSON.parse(readFileSync(0, "utf8")), at, revision)));
} catch {
  console.error("Expected one private client-day report on stdin, --at <UTC ISO time> and --revision <full Git hash>.");
  process.exitCode = 1;
}
