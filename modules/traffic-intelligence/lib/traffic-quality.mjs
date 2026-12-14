import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { trafficCoverage } from "./traffic-coverage.mjs";

const POLLS = 9;
const INTERVAL = 300_000;
const MIN_BLOCK_BYTES = 10 * 1024 * 1024;
const MINIMUM = 80;

function passes(part, total, threshold = MINIMUM) {
  return total > 0 && BigInt(part) * 100n >= BigInt(total) * BigInt(threshold);
}

function timestamp(value) {
  return typeof value === "string" && value.endsWith("Z") ? Date.parse(value) : NaN;
}

function consistent(row, sample) {
  const active = [row.via_vps_bytes, row.direct_bytes, row.unknown_bytes].filter(n => n > 0).length;
  const route = active > 1 ? "Mixed" : row.via_vps_bytes ? "VPS" : row.direct_bytes ? "Direct" : "Unknown";
  return sample?.status === "ok" && row.accounting_status === "ok" &&
    ["conntrack_event_delta", "conntrack_connection_delta"].includes(sample.source) &&
    row.sources?.[0] === "traffic-evidence" && row.sources[1] === sample.source &&
    sample.allocation_basis === "observed_delta" && row.allocation_basis === "observed_delta" &&
    row.byte_confidence === "observed" && row.connections === sample.connections &&
    row.route === route && row.client_key === (sample.client_key || sample.client_ip) &&
    row.event_ts_utc === sample.ts && row.client_ip === sample.client_ip &&
    row.destination_ip === sample.remote_ip && row.protocol === sample.proto &&
    String(row.destination_port) === String(sample.remote_port) &&
    [row.bytes, row.bytes_up, row.bytes_down, row.via_vps_bytes, row.direct_bytes, row.unknown_bytes]
      .every(n => Number.isSafeInteger(n) && n >= 0) &&
    row.bytes > 0 && row.bytes === row.bytes_up + row.bytes_down &&
    row.bytes === row.via_vps_bytes + row.direct_bytes + row.unknown_bytes &&
    row.bytes === sample.total_bytes && row.bytes_up === sample.out_bytes && row.bytes_down === sample.in_bytes;
}

function streamProof(sample, source, name) {
  const birth = timestamp(sample.connection_start_utc);
  const observed = timestamp(sample.name_observed_utc);
  const end = timestamp(sample.ts);
  return sample.connections === 1 && sample.client_ip && /^[a-f0-9]{16}$/.test(sample.stream_key) &&
    ["conntrack_event_delta", "conntrack_connection_delta"].includes(sample.source) &&
    sample.name_source === source && name && sample.connection_name === name && !isIP(name) &&
    birth <= end && observed <= end && (source === "flow_host" ? Math.abs(birth - observed) <= 3000 :
      birth >= observed && birth - observed <= 600_000);
}

function matchesLink(row, sample, link) {
  return sample.connections === 1 && sample.name_source !== "invalid" &&
    (!sample.stream_key || (sample.connection_start_utc && /^[a-f0-9]{16}$/.test(sample.stream_key))) &&
    link && row.client_ip && link.client_ip === row.client_ip && link.client_key === row.client_key &&
    link.dns_answer_ip === row.destination_ip && link.destination_ip === row.destination_ip &&
    link.protocol === row.protocol && String(link.destination_port) === String(row.destination_port) &&
    link.flow_event_ts_utc === row.event_ts_utc && link.confidence === row.dns_link_confidence;
}

function qualifiedName(row, sample, link, answers) {
  if (!matchesLink(row, sample, link) || sample.name_source === "shared" ||
      !row.dns_qname || row.destination_kind !== "domain" || isIP(row.dns_qname) ||
      (sample.connection_name && sample.connection_name !== row.dns_qname) ||
      link.domain !== row.dns_qname) return false;
  const proof = JSON.parse(link.evidence_json);
  let answer = answers.get(proof.dns_query?.id);
  if (answer && answer.qtype !== "A") return false;
  if (!answer && proof.dns_query?.source === "connection_registry" && link.link_type === "connection_start" &&
      streamProof(sample, "dns_answer", row.dns_qname) && proof.dns_query.ts === sample.name_observed_utc) {
    // The pinned descriptor remains with this single delta after DNS retention.
    answer = proof.dns_query;
  }
  if (proof.sample_id !== row.sample_id || !answer || answer.status !== "ok" || answer.event_type !== "answer" ||
      !["source_seconds", "source_timestamp"].includes(answer.ts_source) ||
      answer.domain !== row.dns_qname || answer.client_ip !== row.client_ip ||
      answer.answer_ip !== row.destination_ip || answer.ts !== link.dns_event_ts_utc) return false;
  const flow = timestamp(sample.ts);
  const dns = timestamp(answer.ts);
  if (sample.connection_start_utc && !(dns <= timestamp(sample.connection_start_utc) &&
      timestamp(sample.connection_start_utc) <= flow)) return false;
  if (link.link_type === "exact_client_ip") {
    return row.dns_status === "exact" && link.confidence === "high" && dns <= flow && flow - dns <= 600_000;
  }
  const start = timestamp(sample.connection_start_utc);
  return link.link_type === "connection_start" && row.dns_status === "approximate_ts" &&
    link.confidence === "medium" && sample.connections === 1 && proof.connection_start_utc === sample.connection_start_utc &&
    dns <= start && start - dns <= 600_000 && start <= flow &&
    (flow - start <= 3_600_000 || streamProof(sample, "dns_answer", row.dns_qname) ||
     streamProof(sample, "flow_host", row.dns_qname));
}

function retainedConsensus(sample, domains, proof, link, start, names) {
  const value = sample.candidate_descriptor;
  if (typeof value !== "string" || value.length > 384 || start % 1000 !== 0 ||
      proof.connection_start_utc !== sample.connection_start_utc || link.domain ||
      [...names].some(name => !domains.includes(name))) return false;
  const payload = ["shared-v1", sample.client_ip, sample.remote_ip, sample.remote_port,
    sample.proto, sample.stream_key, start / 1000, value].join("|");
  if (createHash("sha256").update(payload).digest("hex") !== sample.candidate_digest) return false;
  const entries = value.split(",");
  if (entries.length !== domains.length) return false;
  let latest = -Infinity;
  for (const [i, entry] of entries.entries()) {
    const [age, name] = entry.split(":", 2);
    if (!/^(0|[1-9]\d{0,2})$/.test(age) || Number(age) > 600 || !name || name !== domains[i] ||
        entry !== `${age}:${name}` || (i && name <= domains[i-1])) return false;
    latest = Math.max(latest, start - Number(age) * 1000);
  }
  const answer = proof.dns_query;
  return answer?.source === "connection_registry" && answer.client_ip === sample.client_ip &&
    answer.answer_ip === sample.remote_ip && timestamp(answer.ts) === latest && answer.ts === link.dns_event_ts_utc &&
    entries.includes(`${(start - latest) / 1000}:${answer.domain}`);
}

// A shared address can identify an app only through the complete set of
// answers available to this client at connection start (or a legacy poll).
function qualifiedConsensus(row, sample, link, byPeer) {
  const domains = row.dns_candidate_domains;
  if (!Array.isArray(domains) || domains.length < 2 || domains.length > 32 ||
      !matchesLink(row, sample, link) || link.link_type !== "shared_answer" || link.confidence !== "low" ||
      row.dns_qname || row.destination_kind !== "ip" || row.destination !== row.destination_ip) return false;
  const proof = JSON.parse(link.evidence_json);
  if (proof.sample_id !== row.sample_id || JSON.stringify(proof.candidate_domains) !== JSON.stringify(domains)) return false;
  const flow = timestamp(sample.ts);
  const start = sample.connection_start_utc ? timestamp(sample.connection_start_utc) : flow;
  if (!(start <= flow)) return false;
  const names = new Set();
  let linked = false;
  for (const answer of byPeer.get(JSON.stringify([row.client_ip, row.destination_ip])) ?? []) {
    const age = start - timestamp(answer.ts);
    if (!(age >= 0 && age <= 600_000)) continue;
    if (answer.id === proof.dns_query?.id && answer.ts === link.dns_event_ts_utc) linked = true;
    names.add(answer.domain);
  }
  if (sample.name_source === "shared") {
    if (!sample.stream_key) return false;
    if (Object.hasOwn(sample, "candidate_descriptor")) {
      return retainedConsensus(sample, domains, proof, link, start, names);
    }
    if (createHash("sha256").update(domains.join("\n")).digest("hex") !== sample.candidate_digest) return false;
  } else if (sample.name_source || flow - start > 3_600_000) return false;
  return linked && JSON.stringify([...names].sort()) === JSON.stringify(domains);
}

// Share the evidence checks, never the release decision, with diagnostics.
function checkedSamples(report, now, period) {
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
  if (period) {
    // Both endpoints must have an actual poll. The first is a baseline.
    const { start, end } = period;
    const aligned = all.filter(t => t >= start - 30_000 && t <= end + 30_000);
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
  const links = new Map(report.dns_links.map(l => [l.id, l]));
  const answers = new Map(raw.dns_queries.map(q => [q.id, q]));
  if (links.size !== report.dns_links.length || answers.size !== raw.dns_queries.length) return invalid;
  const byPeer = new Map();
  for (const answer of answers.values()) {
    if (answer.qtype !== "A" || answer.event_type !== "answer" || answer.status !== "ok" ||
        !["source_seconds", "source_timestamp"].includes(answer.ts_source)) continue;
    const key = JSON.stringify([answer.client_ip, answer.answer_ip]);
    if (!byPeer.has(key)) byPeer.set(key, []);
    byPeer.get(key).push(answer);
  }
  const selected = [], seen = new Set();
  const totals = times.map(() => 0), counts = times.map(() => 0);
  for (const row of flows) {
    const t = timestamp(row.event_ts_utc);
    if (t < times[0] || (period && t > times.at(-1))) continue;
    const sample = samples.get(row.sample_id);
    if (!row.fact_id || seen.has(row.fact_id) || !consistent(row, sample)) return invalid;
    samples.delete(row.sample_id);
    seen.add(row.fact_id);
    totals[slots.get(t)] += row.bytes;
    counts[slots.get(t)]++;
    // Weak, shared and IP-only rows retain every measured byte in the base.
    let qualified, consensus;
    try {
      const link = links.get(row.dns_link_id);
      qualified = qualifiedName(row, sample, link, answers);
      consensus = row.dns_status === "shared" && qualifiedConsensus(row, sample, link, byPeer);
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
  const coverage = trafficCoverage({ ...report, traffic_facts: selected });
  return { coverage, totals, counts, times, selected };
}

export function observedInterval(report, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) throw new Error();
  const { coverage, counts, times, selected } = checkedSamples(report, end, { start, end });
  if (!coverage || counts.some(n => !n || n === 1200 || n >= 2400)) throw new Error();
  const up = selected.reduce((sum, row) => sum + row.bytes_up, 0);
  return { coverage, polls: times.length, up, down: coverage.flowBytes - up };
}

// Fail closed on bad arithmetic or missing evidence. The offline unit tests
// inject a clock. The release command always takes the current wall clock.
export function checkTrafficQuality(report, now = Date.now()) {
  const result = checkedSamples(report, now);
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
  const dnsPass = passes(coverage.dns.namedBytes, coverage.flowBytes);
  const destinationsPass = passes(coverage.destinations.identifiedBytes, coverage.flowBytes);
  const appsPass = passes(coverage.applications.identifiedCatalogBytes, coverage.destinations.identifiedBytes);
  const status = reasons.length ? "insufficient" : destinationsPass && appsPass ? "pass" : "below_minimum";
  // A verified per-flow host counts toward name coverage, never DNS coverage.
  const warnings = destinationsPass && !dnsPass ? ["dns_below_target"] : [];
  return { status, minimumPct: MINIMUM, targetPct: MINIMUM, dnsPass, destinationsPass, appsPass, warnings, reasons,
    polls: times.length, blockBytes: blocks, coverage };
}
