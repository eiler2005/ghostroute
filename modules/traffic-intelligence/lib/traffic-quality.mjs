import { matchesObservedFlowSample, trafficCoverage } from "./traffic-coverage.mjs";
import { indexTrafficNames, qualifiedConsensus, qualifiedName, streamProof } from "./traffic-name-evidence.mjs";

const POLLS = 9;
const INTERVAL = 300_000;
const MIN_BLOCK_BYTES = 10 * 1024 * 1024;
const DESTINATIONS_MINIMUM = 45;
const DESTINATIONS_TARGET = 60;
const DNS_TARGET = 80;
const APPS_MINIMUM = 80;

function passes(part, total, threshold) {
  return total > 0 && BigInt(part) * 100n >= BigInt(total) * BigInt(threshold);
}

function timestamp(value) {
  return typeof value === "string" && value.endsWith("Z") ? Date.parse(value) : NaN;
}

// Share the evidence checks, never the release decision, with diagnostics.
function checkedSamples(report, now, period, details) {
  const invalid = { status: "invalid", dnsPass: false, appsPass: false };
  const raw = report?.traffic_evidence;
  if (report?.schema_version !== 3 || report.source?.source_report !== "traffic-evidence" ||
      raw?.schema_version !== 1 || ![raw.flow_samples, raw.dns_queries, report.dns_links, report.traffic_facts].every(Array.isArray) ||
      !Number.isFinite(now) || !Number.isFinite(timestamp(report.generated_at))) return invalid;
  const countsReported = report.collector_metrics?.source_row_counts;
  if (countsReported?.traffic_facts !== report.traffic_facts.length ||
      countsReported.flow_samples !== raw.flow_samples.length || countsReported.dns_queries !== raw.dns_queries.length ||
      countsReported.dns_links !== report.dns_links.length) return invalid;
  const flows = report.traffic_facts.filter(row => row?.evidence_level === "flow_sample");
  const all = [...new Set(raw.flow_samples.map(s => timestamp(s.ts)))].sort((a,b) => a-b);
  let times = all.slice(-POLLS);
  if (period?.lab) {
    // A cold start has a baseline receipt but no rows to discard.
    times = all;
    if (times.length !== 12 || flows.some(row => !times.includes(timestamp(row.event_ts_utc)))) return invalid;
  } else if (period) {
    const { start, end } = period;
    const aligned = all.filter(t => t >= start - 30_000 && t <= end + 30_000);
    // Both endpoints must have an actual poll. The first is a baseline.
    if (aligned.length < 2 || Math.abs(aligned[0] - start) > 30_000 ||
        Math.abs(aligned.at(-1) - end) > 30_000 ||
        aligned.some((t,i) => i && Math.abs(t - aligned[i-1] - INTERVAL) > 30_000)) return invalid;
    times = aligned.slice(1);
  }
  if ((!times.length && flows.length) || times.some(t => !Number.isFinite(t)) || flows.some(f => !Number.isFinite(timestamp(f.event_ts_utc)))) return invalid;
  const slots = new Map(times.map((time,i) => [time,i]));
  const samples = new Map();
  for (const sample of raw.flow_samples) {
    if (!slots.has(timestamp(sample.ts))) continue;
    if (!sample.sample_id || samples.has(sample.sample_id)) return invalid;
    samples.set(sample.sample_id, sample);
  }
  const names = indexTrafficNames(report.dns_links, raw.dns_queries);
  if (!names) return invalid;
  const selected = [], seen = new Set();
  const totals = times.map(() => 0), counts = times.map(() => 0);
  for (const row of flows) {
    const t = timestamp(row.event_ts_utc);
    if (t < times[0] || (period && t > times.at(-1))) continue;
    const sample = samples.get(row.sample_id);
    if (!row.fact_id || seen.has(row.fact_id) || !matchesObservedFlowSample(row, sample)) return invalid;
    samples.delete(row.sample_id);
    seen.add(row.fact_id);
    totals[slots.get(t)] += row.bytes;
    counts[slots.get(t)]++;
    // Weak, shared and IP-only rows retain every measured byte in the base.
    let qualified, consensus;
    try {
      const link = names.byLinkId.get(row.dns_link_id);
      qualified = qualifiedName(row, sample, link, names.byAnswerId);
      consensus = row.dns_status === "shared" && qualifiedConsensus(row, sample, link, names.byPeer);
    } catch {
      return invalid;
    }
    const host = row.dns_status === "no_match" && !row.dns_link_id && !row.dns_qname &&
      streamProof(sample, "flow_host", row.connection_host);
    if (qualified && row.destination !== row.dns_qname) return invalid;
    if (row.connection_host && !host) return invalid;
    selected.push(qualified || host || consensus ? row : {
      ...row, dns_qname: "", destination_kind: "ip", dns_candidate_domains: undefined,
    });
  }
  if (samples.size || !Number.isSafeInteger(totals.reduce((a,b) => a+b, 0))) return invalid;
  const coverage = trafficCoverage({ ...report, traffic_facts: selected }, { details });
  return { coverage, totals, counts, times, selected };
}

export function observedInterval(report, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) throw new Error();
  const { coverage, counts, times, selected } = checkedSamples(report, end, { start, end });
  if (!coverage || counts.some(n => !n || n === 1200 || n >= 2400)) throw new Error();
  const up = selected.reduce((sum, row) => sum + row.bytes_up, 0);
  return { coverage, polls: times.length, up, down: coverage.flowBytes - up };
}

// Diagnostic only: an isolated cold-start hour pairs an empty baseline receipt
// with twelve sampled supervisor receipts. It never feeds the release decision.
export function observedLabHour(report, edges) {
  if (!Array.isArray(edges) || edges.length !== 13 || [...edges].some((edge, i) =>
      !Number.isSafeInteger(edge?.time) || !Number.isSafeInteger(edge?.facts) ||
      edge?.reason !== (i ? "sampled" : "baseline_initialized") ||
      (i ? edge.facts < 1 || edge.facts === 1200 || edge.facts >= 2400 : edge.facts !== 0) ||
      Math.abs(edge.time - edges[0].time - i * INTERVAL) > 30_000 ||
      (i && Math.abs(edge.time - edges[i-1].time - INTERVAL) > 30_000))) throw new Error();
  const { coverage, counts, times, selected } = checkedSamples(report, edges.at(-1).time, { lab: true });
  if (!coverage || times.some((t, i) => t !== edges[i+1].time || counts[i] !== edges[i+1].facts)) throw new Error();
  const up = selected.reduce((sum, row) => sum + row.bytes_up, 0);
  return { diagnosticOnly: true, coverage, polls: times.length, up, down: coverage.flowBytes - up };
}

// Fail closed on bad arithmetic or missing evidence. The offline unit tests
// inject a clock. The release command always takes the current wall clock.
export function checkTrafficQuality(report, now = Date.now(), details) {
  const result = checkedSamples(report, now, undefined, details);
  if (!result.coverage) return result;
  const { coverage, totals, counts, times } = result;
  const blocks = [0,3,6].map(i => totals.slice(i,i+3).reduce((a,b) => a+b, 0));
  const generated = timestamp(report.generated_at);
  const gaps = times.some((t,i) => i > 0 && Math.abs(t - times[i-1] - INTERVAL) > 30_000);
  const reasons = [];
  if (times.length !== POLLS || gaps) reasons.push("poll_gap");
  if (generated > now + 30_000 || now - generated > 2 * INTERVAL ||
      times.at(-1) > generated + 30_000 || now - times.at(-1) > 2 * INTERVAL) reasons.push("stale_or_future");
  // Legacy and current rows can coexist in RAM after a sampler upgrade.
  // An exact hit on the legacy ceiling cannot prove a complete interval.
  if (counts.some(n => n === 1200 || n >= 2400)) reasons.push("poll_limit");
  if (blocks.some(n => n < MIN_BLOCK_BYTES)) reasons.push("low_volume");
  const dnsPass = passes(coverage.dns.namedBytes, coverage.flowBytes, DNS_TARGET);
  const destinationsPass = passes(coverage.destinations.identifiedBytes, coverage.flowBytes, DESTINATIONS_MINIMUM);
  const destinationsTargetMet = passes(coverage.destinations.identifiedBytes, coverage.flowBytes, DESTINATIONS_TARGET);
  const appsPass = passes(coverage.applications.identifiedCatalogBytes, coverage.destinations.identifiedBytes, APPS_MINIMUM);
  const status = reasons.length ? "insufficient" : destinationsPass && appsPass ? "pass" : "below_minimum";
  // A verified per-flow host counts toward name coverage, never DNS coverage.
  const warnings = [];
  if (destinationsPass && !dnsPass) warnings.push("dns_below_target");
  if (destinationsPass && !destinationsTargetMet) warnings.push("destinations_below_target");
  const requiredBytes = Number((BigInt(coverage.flowBytes) * BigInt(DESTINATIONS_MINIMUM) + 99n) / 100n);
  const { noClientAnswerBytes } = coverage.unidentified.udp;
  // Optimistic bound for improving correlation with answers in this report.
  const upperBoundBytes = noClientAnswerBytes == null ? null : coverage.flowBytes - noClientAnswerBytes;
  const destinationGap = {
    missingBytes: Math.max(0, requiredBytes - coverage.destinations.identifiedBytes),
    upperBoundBytes,
    needsNewEvidence: upperBoundBytes === null ? null : upperBoundBytes < requiredBytes,
  };
  return { status, minimumPct: DESTINATIONS_MINIMUM, targetPct: DESTINATIONS_TARGET,
    appsMinimumPct: APPS_MINIMUM, dnsTargetPct: DNS_TARGET, dnsPass, destinationsPass, destinationsTargetMet,
    appsPass, warnings, reasons, polls: times.length, blockBytes: blocks, coverage, destinationGap };
}
