#!/usr/bin/env node
import { lstatSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { meetingRanges, trafficCoverage } from "../lib/traffic-coverage.mjs";
import { checkTrafficQuality, observedInterval, observedLabHour } from "../lib/traffic-quality.mjs";
import { formatTrafficTypeSummary } from "../lib/traffic-type-summary.mjs";
import { trafficDetails } from "../lib/traffic-details.mjs";
import { assessRelease } from "../lib/release-quality/criteria.mjs";
import { releaseVersions } from "../lib/release-quality/versions.mjs";

const sampled = value => typeof value === "string" && value.endsWith("Z") ? Date.parse(value) : NaN;

try {
  const { values: { summary: summaries, ...values } } = parseArgs({options: {
    check: {type: "boolean"},
    summary: {type: "string", multiple: true},
    since: {type: "string"},
    "zoom-meetings-cidrs": {type: "string"},
    hour: {type: "string", multiple: true},
    "lab-hour": {type: "string", multiple: true},
  }});
  const summary = summaries?.[0];
  if (summaries && (summaries.length !== 1 || !["ru", "en"].includes(summary))) {
    throw new Error("Expected one summary language");
  }
  const print = result => console.log(summary
    ? formatTrafficTypeSummary(result, summary, { check: values.check }) : JSON.stringify(result, null, 2));
  const labHour = values["lab-hour"]?.[0];
  if (labHour !== undefined && (values["lab-hour"].length !== 1 || Object.keys(values).length !== 1)) {
    throw new Error("Cannot combine --lab-hour with other modes");
  }
  const hour = values.hour?.[0];
  if (hour !== undefined) {
    if (values.hour.length !== 1 || Object.keys(values).length !== 1) {
      throw new Error("Cannot combine --hour with other modes");
    }
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(hour) ||
        new Date(hour.slice(0, 10)).toISOString().slice(0, 10) !== hour.slice(0, 10)) {
      throw new Error("Expected an ISO start time with seconds and a timezone");
    }
  }
  const since = values.since === undefined ? -Infinity : Date.parse(values.since);
  if (Number.isNaN(since) || (values.since && !/(Z|[+-]\d\d:\d\d)$/.test(values.since))) {
    throw new Error("Expected an ISO time with a timezone");
  }
  const file = values["zoom-meetings-cidrs"];
  const ranges = file ? meetingRanges(readFileSync(file, "utf8")) : undefined;
  const report = JSON.parse(readFileSync(0, "utf8"));
  if (labHour !== undefined) {
    const info = lstatSync(labHour);
    if (!info.isFile() || info.size > 65_536) throw new Error("Expected a small regular journal");
    const lines = readFileSync(labHour, "utf8").split("\n");
    if (lines.length !== 16 || lines.pop() !== "") throw new Error("Expected exactly 15 journal lines");
    const rows = lines.map(line => JSON.parse(line));
    const ready = rows[0], end = rows[14], slots = rows.slice(1, 14);
    if (ready?.kind !== "ready" || ready.slots !== 13 || ready.interval !== 300 ||
        !Number.isSafeInteger(ready.first) || ready.first <= 0 ||
        end?.kind !== "end" || end.status !== "complete" || end.reason !== "complete") {
      throw new Error("Expected one complete lab hour");
    }
    // The declared grid is authoritative: the 5s receipt window is tighter than the helper's 30s alignment.
    slots.forEach((row, i) => {
      const boundary = ready.first + i * 300;
      if (row?.kind !== "slot" || row.slot !== i || row.boundary !== boundary ||
          !Number.isSafeInteger(row.snapshot?.time) || Math.abs(row.snapshot.time - boundary * 1000) > 5_000 ||
          (i && (!Number.isInteger(row.seconds) || row.seconds < 259 || row.seconds > 298))) {
        throw new Error("Expected 13 ordered slot receipts");
      }
    });
    const edges = slots.map(row => row.snapshot);
    const { coverage, polls, up, down } = observedLabHour(report, edges);
    print({
      diagnosticOnly: true,
      startUtc: new Date(edges[0].time).toISOString(),
      endUtc: new Date(edges.at(-1).time).toISOString(),
      durationSeconds: (edges.at(-1).time - edges[0].time) / 1000,
      polls, up, down, coverage,
      listeningSeconds: slots.slice(1).reduce((sum, row) => sum + row.seconds, 0),
      tlsCompleteSlots: slots.slice(1).filter(row => row.wire_reason === "ok" && row.kernel_drops === 0).length,
    });
  } else if (hour !== undefined) {
    const start = Date.parse(hour);
    if (!Number.isSafeInteger(start)) throw new Error("Invalid --hour start time");
    const end = start + 3_600_000;
    const samples = report.traffic_evidence.flow_samples.filter(s => {
      const t = sampled(s.ts);
      return t >= start - 30_000 && t <= end + 30_000;
    });
    if (samples.some(s => typeof s.sample_id !== "string" || !s.sample_id) ||
        new Set(samples.map(s => s.sample_id)).size !== samples.length) {
      throw new Error("Expected complete, unique sample IDs");
    }
    const times = [...new Set(samples.map(s => sampled(s.ts)))].sort((a, b) => a - b);
    if (times.length !== 13 || times.some((t, i) => Math.abs(t - start - i * 300_000) > 30_000) ||
        Math.abs(times.at(-1) - times[0] - 3_600_000) > 30_000) {
      throw new Error("Expected 13 aligned five-minute edges across the fixed hour");
    }
    // The first group anchors the clock. Its bytes do not enter observedInterval.
    const anchor = new Set(samples.filter(s => sampled(s.ts) === times[0]).map(s => s.sample_id));
    if (anchor.size === 1200 || anchor.size >= 2400) throw new Error("Capped anchor poll");
    for (const row of report.traffic_facts) {
      if (row.evidence_level === "flow_sample" && sampled(row.event_ts_utc) === times[0] &&
          !anchor.delete(row.sample_id)) throw new Error("Unmatched anchor fact");
    }
    if (anchor.size) throw new Error("Missing anchor facts");
    const { coverage, polls, up, down } = observedInterval(report, start, end);
    print({
      diagnosticOnly: true,
      startUtc: new Date(times[0]).toISOString(),
      endUtc: new Date(times.at(-1)).toISOString(),
      durationSeconds: (times.at(-1) - times[0]) / 1000,
      polls, up, down, coverage,
    });
  } else {
    if (values.check && (values.since || file)) throw new Error("Cannot filter a release check");
    const details = values.check && trafficDetails(null);
    const result = values.check ? checkTrafficQuality(report, Date.now(), details) : trafficCoverage(report, {since, ranges});
    if (values.check && result.coverage) {
      const { polls } = details.finish(result.coverage);
      // This command qualifies input in the checkout, independently of VPS activation.
      const { collector } = releaseVersions(report.traffic_evidence.collector_metrics?.revision);
      const { quality, reasons } = assessRelease(result, polls, report.traffic_evidence.flow_poll_counts,
        { release: "local", collector });
      Object.assign(result, { quality, reasons, status: quality.overall });
    }
    print(result);
    if (values.check && result.status !== "pass") process.exitCode = 1;
  }
} catch {
  // Avoid printing JSON fragments, operator paths or failed command arguments.
  console.error("Expected traffic-facts --json on stdin. Options: --check, --since <ISO time with zone> --zoom-meetings-cidrs <IPv4 file>, --hour <ISO start time with zone and seconds>, or --lab-hour <receipt journal>. Add --summary ru or --summary en for text.");
  process.exitCode = 1;
}
