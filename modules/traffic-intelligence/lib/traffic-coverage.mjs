import { BlockList, isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { classifyAppFamily, resolveApplication } from "./app-family.mjs";
import { dedicatedUpdateHost, isUpdateHost, transferObservations } from "./traffic-transfers.mjs";
import { classifyDestination } from "./classification.mjs";
import { indexTrafficNames, observedDestination, qualifiedConsensus, qualifiedName, streamProof, validName } from "./traffic-name-evidence.mjs";

// These bases were introduced with the source-set check. Older destination
// lookups alone cannot establish that selected source policy was observed.
const SOURCE_POLICY = new Set([
  "none|dhcp|", "none|dns_policy|", "policy|udp_direct|", "none|managed_udp_drop|",
]);
const STUN_FANOUT_MINIMUM = 32;
const P2P_FLOW_MINIMUM_BYTES = 64 * 1024;
const P2P_POLL_MINIMUM_BYTES = 1024 * 1024;
const P2P_POLL_MINIMUM_PEERS = 4;

// Use the same byte thresholds for snapshots and trial comparisons, before rounding.
const DESTINATIONS_MINIMUM_BP = 4500n;
const DESTINATIONS_TARGET = 60;
const DNS_TARGET = 80;
const APPS_MINIMUM = 80;

function passes(part, total, threshold) {
  return total > 0 && BigInt(part) * 100n >= BigInt(total) * BigInt(threshold);
}

export function coverageCriteria(named, total, apps, dns) {
  const requiredBytes = Number((BigInt(total) * DESTINATIONS_MINIMUM_BP + 9999n) / 10000n);
  const criteria = {
    minimumPct: Number(DESTINATIONS_MINIMUM_BP) / 100, targetPct: DESTINATIONS_TARGET,
    appsMinimumPct: APPS_MINIMUM, dnsTargetPct: DNS_TARGET,
    destinationsPass: total > 0 && named >= requiredBytes,
    destinationsTargetMet: passes(named, total, DESTINATIONS_TARGET),
    appsPass: passes(apps, named, APPS_MINIMUM),
    dnsTargetMet: passes(dns, total, DNS_TARGET),
  };
  return { requiredBytes, criteria };
}

function claimsSelectedPolicy(row) {
  return row?.route_basis === "selected_full_vps" || row?.matched_ipset === "GR_A_FULL_VPS";
}

function percent(part, whole) {
  return whole ? Math.round(part * 1000 / whole) / 10 : null;
}

function confidenceBytes() {
  return { high: 0, medium: 0, low: 0, unknown: 0 };
}

function sumTrafficTypes(byType, total) {
  const byConfidence = confidenceBytes();
  for (const cells of Object.values(byType)) {
    for (const confidence of Object.keys(byConfidence)) byConfidence[confidence] += cells[confidence];
  }
  const typedBytes = byConfidence.high + byConfidence.medium;
  const tentativeBytes = byConfidence.low;
  const unknownBytes = total - typedBytes - tentativeBytes;
  byConfidence.unknown = byType.unknown.unknown = unknownBytes;
  return {
    typedBytes, typedPct: percent(typedBytes, total),
    tentativeBytes, tentativePct: percent(tentativeBytes, total),
    unknownBytes, unknownPct: percent(unknownBytes, total), byConfidence, byType,
  };
}

function namedTrafficType(name, app, clientApp) {
  if (!validName(name) || /^stun[0-9]*\./i.test(name)) return null;
  const host = name.toLowerCase().replace(/\.$/, "");
  if (isUpdateHost(host)) return { type: "software_download", confidence: dedicatedUpdateHost(host) ? "high" : "medium" };
  if (clientApp && classifyDestination(host).traffic_purpose === "meeting") {
    return { type: "video_conferencing", confidence: app.app_confidence };
  }
  if (clientApp) return { type: app.app_category, confidence: app.app_confidence };
  if (!["app_family_catalog", "connection_host"].includes(app.app_source)) return null;
  if (app.traffic_role === "service_system") {
    return { type: "service_background", confidence: app.app_confidence };
  }
  if (app.traffic_role !== "mixed_client_system") return null;
  const destination = classifyDestination(host);
  if (destination.reason_code === "cdn_provider" ||
      !["service_background", "service_system"].includes(destination.traffic_class)) return null;
  return { type: "service_background", confidence: "medium" };
}

function stunQueryTime(row) {
  if (row.event_type !== "query" || row.status !== "ok" || row.answer_ip ||
      !["A", "AAAA"].includes(row.qtype) || !["source_seconds", "source_timestamp"].includes(row.ts_source) ||
      !isIP(row.client_ip) || typeof row.domain !== "string" || row.domain.length > 254 ||
      row.domain !== row.domain.trim() ||
      !/^stun[0-9]{0,59}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i.test(row.domain) ||
      typeof row.ts !== "string" || row.ts !== row.ts.trim() ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(row.ts)) return NaN;
  return Date.parse(row.ts);
}

function latestStunQuery(times, poll) {
  let low = 0, high = times.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (times[mid] <= poll) low = mid + 1;
    else high = mid;
  }
  return times[low - 1] ?? -Infinity;
}

// An operator supplies the provider's published IPv4 meeting ranges locally.
// Never send observed addresses to a lookup service or use these for routing.
export function meetingRanges(text) {
  const ranges = new BlockList();
  for (const line of text.trim().split(/\r?\n/)) {
    const [address, bits, extra] = line.trim().split("/");
    if (extra !== undefined || isIP(address) !== 4 || !/^\d{1,2}$/.test(bits) || +bits < 8 || +bits > 32) {
      throw new Error("Expected one IPv4 meeting prefix per line");
    }
    ranges.addSubnet(address, Number(bits));
  }
  return ranges;
}

function possibleMeeting(row, ranges, lastSeen) {
  if (!ranges || !row.client_ip || row.dns_status !== "no_match" || row.dns_qname || row.sni || row.connection_host ||
      row.destination_kind !== "ip" || isIP(row.destination_ip) !== 4) return false;
  const port = Number(row.destination_port);
  const media = row.protocol === "udp" && (port === 3478 || port === 3479 || (port >= 8801 && port <= 8810))
    || row.protocol === "tcp" && (port === 8801 || port === 8802);
  const age = Date.parse(row.event_ts_utc) - lastSeen;
  return media && age >= 0 && age <= 600_000 && ranges.check(row.destination_ip);
}

function canonicalIp(ip, family = isIP(ip)) {
  return family === 6 ? new URL(`http://[${ip.split("%", 1)[0]}]`).hostname : ip;
}

function duplicateIds(rows, key) {
  const seen = new Set(), duplicates = new Set();
  for (const row of rows) {
    const id = row[key];
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}

function flowConflicts(rows) {
  const factRows = new Map(), sampleRows = new Map();
  const duplicateFacts = new Set(), duplicateFlowSamples = new Set();
  const conflictingFacts = new Set(), conflictingSamples = new Set();
  for (const row of rows) {
    const fact = factRows.get(row.fact_id);
    if (fact) {
      duplicateFacts.add(row.fact_id);
      if (!isDeepStrictEqual(fact, row)) conflictingFacts.add(row.fact_id);
    } else {
      factRows.set(row.fact_id, row);
    }
    const sample = sampleRows.get(row.sample_id);
    if (sample) {
      duplicateFlowSamples.add(row.sample_id);
      if (sample.fact_id !== row.fact_id) conflictingSamples.add(row.sample_id);
    } else {
      sampleRows.set(row.sample_id, row);
    }
  }
  return { duplicateFacts, duplicateFlowSamples, conflictingFacts, conflictingSamples };
}

export function matchesObservedFlowSample(row, sample) {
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

function unnamedTransfer(row, sample) {
  if (!sample || row.dns_status !== "no_match" ||
      row.dns_qname || row.sni || row.connection_host ||
      row.dns_link_id || row.dns_candidate_domains?.length || row.destination_kind !== "ip" ||
      (row.destination && row.destination !== row.destination_ip) || !row.sample_id ||
      (sample.name_source != null && sample.name_source !== "") ||
      sample.connection_name || sample.connection_host || sample.sni) return false;
  const port = String(row.destination_port);
  return /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535 &&
    matchesObservedFlowSample(row, sample);
}

function matchesP2pFlow(row, sample) {
  return row.bytes >= P2P_FLOW_MINIMUM_BYTES && sample?.proto === "udp" &&
    row.bytes_up > 0 && row.bytes_down > 0 && unnamedTransfer(row, sample);
}

// Expose the local selection without adding private fact identifiers to coverage.
export function possibleP2pVideoFactIds(report, { since = -Infinity } = {}) {
  const factIds = new Set();
  analyzeTrafficCoverage(report, { since }, factIds);
  return factIds;
}

// Analyze one v3 report. Both stages use the same flow population. Counter
// intervals, query counts and service guesses cannot supply domain bytes.
export function trafficCoverage(report, options = {}) {
  return analyzeTrafficCoverage(report, options);
}

function analyzeTrafficCoverage(report, { since = -Infinity, ranges, details }, p2pFactIds) {
  if (report.schema_version !== 3 || !Array.isArray(report.traffic_facts)) {
    throw new Error("Expected a traffic-facts v3 report");
  }
  const answers = report.traffic_evidence?.dns_queries;
  const samples = report.traffic_evidence?.flow_samples;
  const byId = samples && new Map(samples.map(sample => [sample.sample_id, sample]));
  const byType = { unknown: confidenceBytes() };
  function countType(type, confidence, bytes, client) {
    byType[type] ??= confidenceBytes();
    byType[type][confidence] += bytes;
    if (type !== "possible_p2p_video") details?.type(type, confidence, bytes, client);
  }
  const unnamed = { shared: 0, rejected: 0, noStart: 0, noNameAtStart: 0, unavailable: 0 };
  const transport = { tcp: 0, udp: 0, other: 0 };
  const coverageByTransport = Object.fromEntries(Object.keys(transport).map(protocol => [
    protocol, { flowBytes: 0, identifiedBytes: 0, identifiedCatalogBytes: 0 },
  ]));
  const addresses = new Set(answers?.map(row => row.answer_ip).filter(Boolean));
  // An answer anywhere in the report is diagnostic only. It can be too late,
  // stale or shared. Never use this index to grant a name to a connection.
  const clientAnswers = new Set();
  const p2pAvailable = Array.isArray(answers) && Array.isArray(samples);
  const p2pIpv6Answers = new Set();
  const stunQueries = new Map(), stunPollsByClient = new Map();
  for (const answer of answers ?? []) {
    if (answer.client_ip && answer.answer_ip && answer.event_type === "answer" && answer.status === "ok") {
      clientAnswers.add(JSON.stringify([answer.client_ip, answer.answer_ip]));
      if (p2pAvailable && (isIP(answer.client_ip) === 6 || isIP(answer.answer_ip) === 6)) {
        p2pIpv6Answers.add(JSON.stringify([canonicalIp(answer.client_ip), canonicalIp(answer.answer_ip)]));
      }
    }
    const time = stunQueryTime(answer);
    if (Number.isFinite(time)) {
      if (!stunQueries.has(answer.client_ip)) stunQueries.set(answer.client_ip, []);
      stunQueries.get(answer.client_ip).push(time);
    }
  }
  for (const times of stunQueries.values()) times.sort((a, b) => a - b);
  const checkP2pEvidence = p2pAvailable && stunQueries.size > 0;
  const flowFacts = byId ? report.traffic_facts.filter(row => row.evidence_level === "flow_sample") : [];
  const duplicateSamples = duplicateIds(samples ?? [], "sample_id");
  const { duplicateFlowSamples, duplicateFacts, conflictingFacts, conflictingSamples } = flowConflicts(flowFacts);
  let nameIndex;
  function hasProvedTypeName(row, sample, method) {
    if (!row.sample_id || !isIP(row.client_ip) || !isIP(row.destination_ip) ||
        duplicateSamples.has(row.sample_id) || conflictingSamples.has(row.sample_id) ||
        conflictingFacts.has(row.fact_id) || !matchesObservedFlowSample(row, sample)) return false;
    if (method === "host") {
      return !row.dns_link_id && streamProof(sample, "flow_host", row.connection_host);
    }
    if (!row.dns_link_id || !Array.isArray(report.dns_links) || !Array.isArray(answers)) return false;
    try {
      if (nameIndex === undefined) nameIndex = indexTrafficNames(report.dns_links, answers);
      if (!nameIndex) return false;
      const link = nameIndex.byLinkId.get(row.dns_link_id);
      return method === "dns" ? row.destination === row.dns_qname &&
        qualifiedName(row, sample, link, nameIndex.byAnswerId) : qualifiedConsensus(row, sample, link, nameIndex.byPeer);
    } catch {
      return false;
    }
  }
  const udpByClient = new Map();
  let largestUdp = 0, udpWithoutStart = 0, udpWithoutAnswer = 0;
  const udpByEvidence = { startAndAnswer: 0, startOnly: 0, answerOnly: 0, neither: 0 };
  const rows = report.traffic_facts.filter(row =>
    row.evidence_level === "flow_sample" && row.bytes > 0 && Date.parse(row.event_ts_utc) >= since
  ).sort((a, b) => Date.parse(a.event_ts_utc) - Date.parse(b.event_ts_utc)
    || Number(Boolean(b.dns_qname)) - Number(Boolean(a.dns_qname)));
  const seen = new Set();
  const anchors = new Map();
  const transfers = p2pAvailable ? transferObservations(rows, report.traffic_evidence.flow_poll_counts) : null;
  let total = 0, named = 0, exact = 0, continued = 0, shared = 0, noAnswer = 0, apps = 0, estimated = 0;
  let hosts = 0, hostApps = 0, consensus = 0;
  let withStart = 0, namedAtStart = 0, completeSamples = Boolean(byId);
  const selectedFullVps = { flowBytes: 0, udpBytes: 0, identifiedBytes: 0, unidentifiedUdpBytes: 0 };
  const selectedSamples = new Set();
  let observedSourcePolicy = false, conflictingSelectedPolicy = false;
  // Process named observations before estimates at the same poll timestamp.
  for (const row of rows) {
    if (!row.fact_id || !Number.isSafeInteger(row.bytes)) throw new Error("Invalid flow fact");
    if (seen.has(row.fact_id)) continue;
    seen.add(row.fact_id);
    total += row.bytes;
    const times = stunQueries.get(row.client_ip);
    let stunGroup;
    if (times && typeof row.client_key === "string" && row.client_key &&
        typeof row.channel === "string" && row.channel) {
      const device = JSON.stringify([row.channel, row.client_key, row.client_ip]);
      if (!stunPollsByClient.has(device)) stunPollsByClient.set(device, new Map());
      const devicePolls = stunPollsByClient.get(device);
      const poll = Date.parse(row.event_ts_utc);
      if (!devicePolls.has(poll)) {
        devicePolls.set(poll, { times, poll, bytes: 0, destinations: new Set(), p2p: null });
      }
      stunGroup = devicePolls.get(poll);
    }
    const protocol = ["tcp", "udp"].includes(row.protocol) ? row.protocol : "other";
    const transportCoverage = coverageByTransport[protocol];
    transportCoverage.flowBytes += row.bytes;
    // Background transfers keep their full byte volume and any proved name.
    // They cannot identify client app use, including via a shared DNS set.
    const service = row.traffic_class === "service_background" || row.traffic_class === "service_system";
    const sample = byId?.get(row.sample_id);
    if (!sample) completeSamples = false;
    const policyMatches = row.sample_id && sample && row.client_ip && row.client_ip === sample.client_ip &&
      (!row.client_key || row.client_key === (sample.client_key || sample.client_ip)) &&
      row.protocol === sample.proto && row.route_source === sample.route_source &&
      row.route_basis === sample.route_basis && row.matched_ipset === sample.matched_ipset;
    const selected = policyMatches && (row.protocol === "tcp" || row.protocol === "udp") &&
      row.route_source === "ipset" && row.route_basis === "selected_full_vps" && row.matched_ipset === "GR_A_FULL_VPS";
    if (selected) {
      if (selectedSamples.has(row.sample_id)) conflictingSelectedPolicy = true;
      selectedSamples.add(row.sample_id);
      observedSourcePolicy = true;
      selectedFullVps.flowBytes += row.bytes;
      if (row.protocol === "udp") selectedFullVps.udpBytes += row.bytes;
    } else if (claimsSelectedPolicy(row) || claimsSelectedPolicy(sample)) {
      conflictingSelectedPolicy = true;
    } else if (policyMatches && !observedSourcePolicy) {
      observedSourcePolicy = SOURCE_POLICY.has(`${row.route_source}|${row.route_basis}|${row.matched_ipset ?? ""}`);
    }
    const clientDetail = details?.observe(row, selected);
    const knownStart = sample?.connections === 1 && sample.connection_start_utc &&
      Date.parse(sample.connection_start_utc) <= Date.parse(row.event_ts_utc);
    if (knownStart) withStart += row.bytes;
    const key = ranges && JSON.stringify([row.channel, row.client_key, row.client_ip]);
    const source = observedDestination(row);
    if (source !== "dns") {
      if (row.dns_status === "shared") shared += row.bytes;
      else if (answers && !addresses.has(row.destination_ip)) noAnswer += row.bytes;
      if (source === "host") {
        hosts += row.bytes;
        transportCoverage.identifiedBytes += row.bytes;
        if (selected) selectedFullVps.identifiedBytes += row.bytes;
        if (knownStart) namedAtStart += row.bytes;
        const { app, matched } = resolveApplication(row, source);
        details?.identified(row, matched, app);
        if (matched) {
          hostApps += row.bytes;
          transportCoverage.identifiedCatalogBytes += row.bytes;
        }
        if (hasProvedTypeName(row, sample, "host")) {
          const label = namedTrafficType(row.connection_host, app, matched);
          if (label && ["high", "medium"].includes(label.confidence)) countType(label.type, "medium", row.bytes);
        }
      } else {
        details?.unnamed(row);
        const answered = clientAnswers.has(JSON.stringify([row.client_ip, row.destination_ip]));
        if (transfers && !service && !row.rejected_name && !answered && !stunQueries.has(row.client_ip) &&
            !duplicateSamples.has(row.sample_id) && !duplicateFlowSamples.has(row.sample_id) &&
            !duplicateFacts.has(row.fact_id) && unnamedTransfer(row, sample)) {
          transfers.add(row, sample, clientDetail ?? null);
        }
        const reason = row.dns_status === "shared" ? "shared" : !sample ? "unavailable"
          : sample.name_source === "invalid" ? "rejected" : !sample.connection_start_utc ? "noStart"
          : sample.name_source ? "rejected" : "noNameAtStart";
        unnamed[reason] += row.bytes;
        transport[protocol] += row.bytes;
        if (row.protocol === "udp") {
          if (selected) selectedFullVps.unidentifiedUdpBytes += row.bytes;
          if (!knownStart) udpWithoutStart += row.bytes;
          if (!answered) {
            udpWithoutAnswer += row.bytes;
            const family = stunGroup && isIP(row.destination_ip);
            if (family) {
              stunGroup.bytes += row.bytes;
              if (stunGroup.destinations.size < STUN_FANOUT_MINIMUM) {
                stunGroup.destinations.add(canonicalIp(row.destination_ip, family));
              }
              if (checkP2pEvidence && !service && matchesP2pFlow(row, sample) &&
                  !duplicateSamples.has(row.sample_id) && !duplicateFlowSamples.has(row.sample_id) &&
                  !duplicateFacts.has(row.fact_id)) {
                const ip = canonicalIp(row.destination_ip, family);
                if (!p2pIpv6Answers.has(JSON.stringify([canonicalIp(row.client_ip), ip]))) {
                  stunGroup.p2p ??= { bytes: 0, upBytes: 0, peers: new Set(), factIds: p2pFactIds && [], clientDetail };
                  const p2p = stunGroup.p2p;
                  p2p.bytes += row.bytes;
                  p2p.upBytes += row.bytes_up;
                  p2p.peers.add(ip);
                  p2p.factIds?.push(row.fact_id);
                }
              }
            }
          }
          const cell = knownStart ? (answered ? "startAndAnswer" : "startOnly")
            : (answered ? "answerOnly" : "neither");
          udpByEvidence[cell] += row.bytes;
          if (row.client_ip) {
            const device = JSON.stringify([row.channel, row.client_key || row.client_ip]);
            const volume = (udpByClient.get(device) || 0) + row.bytes;
            udpByClient.set(device, volume);
            largestUdp = Math.max(largestUdp, volume);
          }
        }
        if (!service && row.dns_status === "shared") {
          const app = classifyAppFamily(row);
          if (app.app_source === "dns_consensus") {
            consensus += row.bytes;
            details?.consensus(row.bytes);
            if (hasProvedTypeName(row, sample, "consensus") && row.dns_candidate_domains.every(domain =>
              !/^stun[0-9]*\./i.test(domain) && classifyAppFamily(domain).app_category === app.app_category)) {
              countType(app.app_category, "medium", row.bytes);
            }
          }
        }
      }
      if (!service && possibleMeeting(row, ranges, anchors.get(key))) estimated += row.bytes;
      continue;
    }
    named += row.bytes;
    transportCoverage.identifiedBytes += row.bytes;
    if (selected) selectedFullVps.identifiedBytes += row.bytes;
    if (knownStart) namedAtStart += row.bytes;
    const strong = row.dns_status === "exact" && row.dns_link_confidence === "high";
    if (strong) exact += row.bytes;
    if (row.dns_status === "approximate_ts" && row.dns_link_confidence === "medium" && row.evidence_json) {
      const evidence = typeof row.evidence_json === "string" ? JSON.parse(row.evidence_json) : row.evidence_json;
      if (evidence.dns_link_type === "connection_start") continued += row.bytes;
    }
    const { app, matched: clientApp } = resolveApplication(row, source);
    details?.identified(row, clientApp, app);
    const canonicalName = name => typeof name === "string" ? name.toLowerCase().replace(/\.$/, "") : "";
    if ([row.sni, row.connection_host].every(name => !name || canonicalName(name) === canonicalName(row.dns_qname)) &&
        hasProvedTypeName(row, sample, "dns")) {
      const label = namedTrafficType(row.dns_qname, app, clientApp);
      if (label && ["high", "medium"].includes(label.confidence)) {
        countType(label.type, strong && label.confidence === "high" ? "high" : "medium", row.bytes);
      }
    }
    if (!clientApp) continue;
    apps += row.bytes;
    transportCoverage.identifiedCatalogBytes += row.bytes;
    if (ranges && strong && app.app_family === "Zoom" && row.client_ip) {
      anchors.set(key, Date.parse(row.event_ts_utc));
    }
  }
  transfers?.finish(countType);
  // Each fact belongs to at most one source. A consensus identifies an app
  // without identifying a destination and cannot increase either name ratio.
  const identified = named + hosts;
  const identifiedApps = apps + hostApps;
  const attributed = identifiedApps + consensus;
  const stunFanout = { bytes: 0, clientPolls: 0 };
  const stableP2pPolls = new Set();
  for (const polls of stunPollsByClient.values()) {
    let previousPoll = -Infinity, previousP2p;
    for (const group of polls.values()) {
      const { times, poll, bytes, destinations, p2p } = group;
      const query = latestStunQuery(times, poll);
      const step = poll - previousPoll;
      // Overlapping lookback windows must not reuse a query for successive P2P polls.
      const fresh = query > previousPoll;
      previousPoll = poll;
      if (destinations.size < STUN_FANOUT_MINIMUM || query <= poll - 300_000) {
        previousP2p = undefined;
        continue;
      }
      stunFanout.bytes += bytes;
      stunFanout.clientPolls++;
      if (!fresh || !p2p || p2p.bytes < P2P_POLL_MINIMUM_BYTES || p2p.peers.size < P2P_POLL_MINIMUM_PEERS) {
        previousP2p = undefined;
        continue;
      }
      if (previousP2p && step >= 270_000 && step <= 330_000) {
        stableP2pPolls.add(previousP2p);
        stableP2pPolls.add(p2p);
      }
      previousP2p = p2p;
    }
  }
  let p2pBytes = 0, p2pUpBytes = 0;
  for (const p2p of stableP2pPolls) {
    details?.p2p(p2p.clientDetail, p2p.bytes);
    p2pBytes += p2p.bytes;
    p2pUpBytes += p2p.upBytes;
    for (const factId of p2p.factIds ?? []) p2pFactIds.add(factId);
  }
  if (p2pBytes) countType("possible_p2p_video", "low", p2pBytes);
  for (const entry of Object.values(coverageByTransport)) {
    entry.identifiedPct = percent(entry.identifiedBytes, entry.flowBytes);
    entry.ofIdentifiedPct = percent(entry.identifiedCatalogBytes, entry.identifiedBytes);
  }
  return {
    firstSampleUtc: rows[0]?.event_ts_utc ?? null,
    lastSampleUtc: rows.at(-1)?.event_ts_utc ?? null,
    samples: seen.size, flowBytes: total,
    byTransport: coverageByTransport,
    trafficTypes: sumTrafficTypes(byType, total),
    possibleP2pVideo: p2pAvailable ? {
      confidence: "low", bytes: p2pBytes, upBytes: p2pUpBytes, downBytes: p2pBytes - p2pUpBytes,
      ofAllPct: percent(p2pBytes, total) ?? 0, clientPolls: stableP2pPolls.size,
    } : null,
    selectedFullVps: completeSamples && byId.size === samples.length && observedSourcePolicy && !conflictingSelectedPolicy
      ? { ...selectedFullVps, ofAllPct: percent(selectedFullVps.flowBytes, total) } : null,
    dns: {
      namedBytes: named, namedPct: percent(named, total),
      exactClientBytes: exact, exactClientPct: percent(exact, total),
      connectionStartBytes: continued, connectionStartPct: percent(continued, total),
      sharedBytes: shared, noAnswerInReportBytes: answers ? noAnswer : null,
    },
    destinations: {
      identifiedBytes: identified, identifiedPct: percent(identified, total), connectionHostBytes: hosts,
    },
    // A cold start can leave active connections without a birth timestamp.
    // These disjoint populations are diagnostic and never change either gate.
    startEvidence: completeSamples ? {
      withStartBytes: withStart, identifiedWithStartBytes: namedAtStart,
      withStartPct: percent(namedAtStart, withStart),
      withoutStartBytes: total - withStart, identifiedWithoutStartBytes: identified - namedAtStart,
      withoutStartPct: percent(identified - namedAtStart, total - withStart),
    } : null,
    unidentified: {
      bytes: total - identified, byReason: unnamed, byTransport: transport,
      udp: {
        largestClientBytes: largestUdp, largestClientPct: percent(largestUdp, transport.udp),
        withoutStartBytes: completeSamples ? udpWithoutStart : null,
        noClientAnswerBytes: answers ? udpWithoutAnswer : null,
        stunFanout: answers ? stunFanout : null,
        // Disjoint start x answer cells over the same unidentified UDP bytes.
        byEvidence: completeSamples && answers ? udpByEvidence : null,
      },
    },
    applications: {
      catalogBytes: apps, ofNamedPct: percent(apps, named), ofAllPct: percent(apps, total),
      connectionHostBytes: hostApps, consensusBytes: consensus,
      identifiedCatalogBytes: identifiedApps, ofIdentifiedPct: percent(identifiedApps, identified),
      attributedBytes: attributed, attributedPct: percent(attributed, total),
    },
    possibleMeetingBytesWithoutName: ranges ? estimated : null,
  };
}
