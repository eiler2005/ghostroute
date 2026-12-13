#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { meetingRanges, trafficCoverage } from "../lib/traffic-coverage.mjs";
import { checkTrafficQuality } from "../lib/traffic-quality.mjs";

try {
  const { values } = parseArgs({options: {
    check: {type: "boolean"},
    since: {type: "string"},
    "zoom-meetings-cidrs": {type: "string"},
  }});
  const since = values.since === undefined ? -Infinity : Date.parse(values.since);
  if (Number.isNaN(since) || (values.since && !/(Z|[+-]\d\d:\d\d)$/.test(values.since))) {
    throw new Error("Expected an ISO time with a timezone");
  }
  const file = values["zoom-meetings-cidrs"];
  const ranges = file ? meetingRanges(readFileSync(file, "utf8")) : undefined;
  const report = JSON.parse(readFileSync(0, "utf8"));
  if (values.check && (values.since || file)) throw new Error("Cannot filter a release check");
  const result = values.check ? checkTrafficQuality(report) : trafficCoverage(report, {since, ranges});
  console.log(JSON.stringify(result, null, 2));
  if (values.check && result.status !== "pass") process.exitCode = 1;
} catch {
  // Avoid printing JSON fragments, operator paths or failed command arguments.
  console.error("Expected traffic-facts --json on stdin. Options: --check or --since <ISO time with zone> --zoom-meetings-cidrs <IPv4 file>");
  process.exitCode = 1;
}
