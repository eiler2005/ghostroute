import { createHash } from "node:crypto";
import { unmatchedCatalogBucket } from "./app-family.mjs";
import { emptyBytes } from "./release-quality/criteria.mjs";
import { verifiedPreviousDayFlows } from "./accounting/previous-day.mjs";
import { trafficCoverage } from "./traffic-coverage.mjs";

// The caller has already checked each fact against its original sample.
// Count only those facts, without a second classification or a second window.
function group() {
  return { flowBytes: 0, namedBytes: 0, appBytes: 0, typedBytes: 0, consensusBytes: 0,
    downloadBytes: 0, uploadBytes: 0, udpHttpsBytes: 0, networks: [], types: [],
    fullVps: { flowBytes: 0, udpBytes: 0, identifiedBytes: 0, unidentifiedUdpBytes: 0 } };
}

function addType(group, key, confidence, bytes) {
  if (confidence === "high" || confidence === "medium") group.typedBytes += bytes;
  let entry = group.types.find(row => row.key === key && row.confidence === confidence);
  if (!entry) {
    entry = { key, confidence, bytes: 0 };
    group.types.push(entry);
  }
  entry.bytes += bytes;
}

const REASONS = new Set([
  "start_memory", "start_window_elapsed", "load", "memory", "memory_below_100_mib", "iowait",
  "rss_limit", "swap_enabled", "reader_error", "disabled", "runtime_unavailable", "late",
  "facts_unavailable", "resources_unavailable", "legacy_conflict", "incomplete_observation",
  "output_conflict", "reader_no_receipt", "scheduler_missing", "kernel_drops", "packet_limit",
  "event_limit", "clock_changed", "signal", "publication_timeout", "resource_probe_failed",
  "history_limit", "iowait_unavailable", "busy", "capture_limit", "observer_error", "no_leases",
  "no_eligible_leases", "lock_conflict", "policy_unavailable", "reader_conflict", "mode_disabled",
  "trial_conflict", "disabled_flag", "hosts_conflict", "plan_inactive", "status_conflict",
]);

function collectorStatus(events, end) {
  if (!end || !Array.isArray(events) || !events.length || events.length > 12) return null;
  const last = Math.floor((Date.parse(end) / 1000 - 60) / 300) * 300 + 60 - 300;
  if (!Number.isSafeInteger(last)) return null;
  const seen = new Set(), reasons = Object.create(null);
  let complete = 0, skipped = 0;
  for (const event of events) {
    if (!event || typeof event !== "object") return null;
    const { epoch, reason } = event;
    if (!Number.isSafeInteger(epoch) || (epoch - 60) % 300 || seen.has(epoch) ||
        typeof reason !== "string" || !/^[a-z0-9_]{1,40}$/.test(reason)) return null;
    seen.add(epoch);
    if (epoch > last || epoch < last - 8 * 300) continue;
    if (reason === "complete") complete++;
    else {
      skipped++;
      const key = REASONS.has(reason) ? reason : "other";
      reasons[key] = (reasons[key] || 0) + 1;
    }
  }
  if (!complete && !skipped) return null;
  return { slots: 9, complete, skipped, missing: 9 - complete - skipped, reasons };
}

export function lateReleasePolls(facts) {
  const rows = verifiedPreviousDayFlows(facts.generated_at, facts);
  if (!rows.length) return [];
  const details = trafficDetails(null);
  const samples = rows.map(row => JSON.parse(row.evidence_json).sample);
  const coverage = trafficCoverage({ schema_version: 3, traffic_facts: rows,
    dns_links: facts.previous_day.dns_links, traffic_evidence: { flow_samples: samples, dns_queries: [] } }, { details });
  return details.finish(coverage).polls.filter(p => p.facts !== 1200 && p.facts < 2400)
    .map(p => ({ ...p, verified: true, late: true }));
}

export function trafficDetails(catalog) {
  const overall = group(), groups = new Map(), conflicts = new Set();
  const catalogGaps = { backgroundBytes: 0, providerBytes: 0, gapBytes: 0 };
  const polls = new Map();
  let current, selected, poll;
  return {
    observe(row, isSelected) {
      const time = Date.parse(row.event_ts_utc);
      if (!polls.has(time)) polls.set(time, { time, facts: 0, ...emptyBytes() });
      poll = polls.get(time);
      poll.facts++;
      poll.flowBytes += row.bytes;
      poll.uploadBytes += row.bytes_up;
      poll.downloadBytes += row.bytes_down;
      if (row.protocol === "tcp") poll.tcpBytes += row.bytes;
      if (row.protocol === "udp") poll.udpBytes += row.bytes;
      selected = isSelected;
      const key = row.client_key;
      current = undefined;
      if (typeof key === "string" && key && key.length <= 256) {
        if (!groups.has(key) && groups.size < 256) groups.set(key, { client: group(), ip: row.client_ip });
        const saved = groups.get(key);
        if (saved && saved.ip !== row.client_ip) conflicts.add(key);
        current = saved?.client;
      }
      for (const cell of [overall, current]) {
        if (!cell) continue;
        cell.flowBytes += row.bytes;
        cell.downloadBytes += row.bytes_down;
        cell.uploadBytes += row.bytes_up;
        if (selected) {
          cell.fullVps.flowBytes += row.bytes;
          if (row.protocol === "udp") cell.fullVps.udpBytes += row.bytes;
        }
      }
      return current;
    },
    identified(row, clientApp, app) {
      poll.namedBytes += row.bytes;
      if (clientApp) poll.appBytes += row.bytes;
      if (!clientApp) {
        const host = (row.dns_qname || row.connection_host).toLowerCase();
        const bucket = unmatchedCatalogBucket(host, app, row.traffic_class);
        catalogGaps[bucket] += row.bytes;
        poll[bucket] += row.bytes;
      }
      for (const cell of [overall, current]) {
        if (!cell) continue;
        cell.namedBytes += row.bytes;
        if (clientApp) cell.appBytes += row.bytes;
        if (selected) cell.fullVps.identifiedBytes += row.bytes;
      }
    },
    unnamed(row) {
      const key = catalog?.lookup(row.destination_ip);
      for (const cell of [overall, current]) {
        if (!cell) continue;
        if (row.protocol === "udp") {
          if (String(row.destination_port) === "443") cell.udpHttpsBytes += row.bytes;
          if (selected) cell.fullVps.unidentifiedUdpBytes += row.bytes;
        }
        if (!key) continue;
        let item = cell.networks.find(item => item.key === key);
        if (!item) {
          item = { key, downloadBytes: 0, uploadBytes: 0 };
          cell.networks.push(item);
        }
        item.downloadBytes += row.bytes_down;
        item.uploadBytes += row.bytes_up;
      }
    },
    consensus(bytes) {
      overall.consensusBytes += bytes;
      if (current) current.consensusBytes += bytes;
    },
    type(key, confidence, bytes, client = current) {
      addType(overall, key, confidence, bytes);
      if (client) addType(client, key, confidence, bytes);
    },
    p2p(client, bytes) {
      addType(overall, "possible_p2p_video", "low", bytes);
      if (client) addType(client, "possible_p2p_video", "low", bytes);
    },
    finish(coverage, observations, generatedAt = coverage.lastSampleUtc) {
      if (overall.appBytes + catalogGaps.backgroundBytes + catalogGaps.providerBytes + catalogGaps.gapBytes !== overall.namedBytes ||
          overall.flowBytes !== coverage.flowBytes || overall.namedBytes !== coverage.destinations.identifiedBytes ||
          overall.appBytes !== coverage.applications.identifiedCatalogBytes ||
          overall.typedBytes !== coverage.trafficTypes.typedBytes ||
          overall.consensusBytes !== coverage.applications.consensusBytes) throw new Error("Inconsistent detail totals");
      const window = { windowStart: coverage.firstSampleUtc, windowEnd: coverage.lastSampleUtc,
        catalogAt: catalog?.generatedAt ?? null };
      const clients = {};
      for (const [key, { client }] of groups) {
        if (conflicts.has(key)) continue;
        if (!coverage.selectedFullVps) client.fullVps = null;
        const id = createHash("sha256").update(key).digest("hex");
        clients[id] = { ...window, ...client };
      }
      const intelligence = { ...window, ...overall, fullVps: coverage.selectedFullVps, catalogGaps,
        collector: collectorStatus(observations, generatedAt) };
      return { intelligence, clients, polls: [...polls.values()] };
    },
  };
}
