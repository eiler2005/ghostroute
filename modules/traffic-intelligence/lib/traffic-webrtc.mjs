import { isIP } from "node:net";
import { possibleP2pVideoFactIds } from "./traffic-coverage.mjs";

const POLL_MS = 300_000;
const MAX_STATS_GAP_MS = 10_000;
const DIRECT_CANDIDATES = new Set(["host", "srflx", "prflx"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const counter = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === "string" && value.length > 0;
const time = value => typeof value === "string" && value.endsWith("Z") ? Date.parse(value) : NaN;

function unicast(value) {
  if (typeof value !== "string" || value.includes("%")) return null;
  const family = isIP(value);
  if (family === 4) {
    const first = Number(value.split(".", 1)[0]);
    return first > 0 && first < 224 ? value : null;
  }
  if (family !== 6) return null;
  const address = new URL(`http://[${value}]`).hostname.slice(1, -1);
  if (address === "::" || address.startsWith("ff")) return null;
  if (!address.startsWith("::ffff:")) return address;
  const [high, low] = address.slice(7).split(":").map(word => parseInt(word, 16));
  return unicast([high >> 8, high & 255, low >> 8, low & 255].join("."));
}

function origin(value) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.origin;
  } catch {
    return null;
  }
}

function selectedPairs(stats, client) {
  const pairs = new Map();
  if (!object(stats)) return pairs;
  const get = key => id(key) && Object.hasOwn(stats, key) ? stats[key] : undefined;
  for (const [transportId, transport] of Object.entries(stats)) {
    if (transport?.type !== "transport") continue;
    const pair = get(transport.selectedCandidatePairId);
    if (pair?.type !== "candidate-pair" || pair.state !== "succeeded" ||
        !counter(pair.bytesSent) || !counter(pair.bytesReceived)) continue;
    const local = get(pair.localCandidateId), remote = get(pair.remoteCandidateId);
    if (local?.type !== "local-candidate" || remote?.type !== "remote-candidate" ||
        [local, remote].some(candidate => candidate.protocol !== "udp" ||
          !DIRECT_CANDIDATES.has(candidate.candidateType))) continue;
    const address = unicast(remote.address ?? remote.ip);
    if (!address || !Number.isInteger(remote.port) || remote.port < 1 || remote.port > 65535) continue;
    const host = local.candidateType === "host" ? (local.address ?? local.ip) : local.relatedAddress;
    const localIp = unicast(host);
    const redacted = host == null || host === "" ||
      (typeof host === "string" && /^[a-z0-9-]+\.local\.?$/i.test(host));
    if (!redacted && localIp !== client) continue;
    const changes = transport.selectedCandidatePairChanges;
    if (changes !== undefined && !counter(changes)) continue;
    const key = JSON.stringify([transportId, transport.selectedCandidatePairId, pair.localCandidateId,
      pair.remoteCandidateId, local.candidateType, remote.candidateType, localIp ?? host ?? "",
      local.port, address, remote.port, changes]);
    pairs.set(key, { endpoint: `${address}|${remote.port}`,
      up: pair.bytesSent, down: pair.bytesReceived, redacted });
  }
  return pairs;
}

function parseDumpJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error("Invalid RTCStatsDump JSON");
  }
}

function browserIntervals(dump, client, scopedOrigin, observe) {
  const lines = dump.split(/\r?\n/);
  if (lines[0] !== "RTCStatsDump" || parseDumpJson(lines[1])?.fileFormat !== 3) {
    throw new Error("Expected RTCStatsDump format 3");
  }
  let timestamp = 0;
  const peers = new Map();
  for (let i = 2; i < lines.length; i++) {
    if (i === lines.length - 1 && lines[i] === "") break;
    const entry = parseDumpJson(lines[i]);
    if (!Array.isArray(entry) || entry.length < 4 || !Number.isFinite(entry.at(-1))) {
      throw new Error("Invalid RTCStatsDump event");
    }
    // The exported delta is global, including events from other peers and frames.
    timestamp += entry.at(-1);
    if (!(timestamp > 0 && timestamp <= 8.64e15)) throw new Error("Invalid RTCStatsDump timestamp");
    const [event, peerId, value, url] = entry;
    if (!id(peerId) && !counter(peerId)) continue;
    const peer = peers.get(peerId);
    if (event === "create") {
      if (peer) {
        peer.scoped = false;
        peer.previous = undefined;
        peer.latest = timestamp;
      } else {
        peers.set(peerId, { scoped: entry.length >= 5 && origin(url) === scopedOrigin, latest: timestamp });
      }
      continue;
    }
    if (event !== "getStats" || !peer) continue;
    const current = selectedPairs(value, client);
    const previous = peer.previous;
    const latest = peer.latest;
    peer.previous = { timestamp, pairs: current };
    peer.latest = Math.max(latest, timestamp);
    if (!previous || previous.timestamp < latest || timestamp <= previous.timestamp ||
        timestamp - previous.timestamp > MAX_STATS_GAP_MS) continue;
    for (const [key, pair] of current) {
      const before = previous.pairs.get(key);
      if (!before) continue;
      const up = pair.up - before.up, down = pair.down - before.down;
      if (up >= 0 && down >= 0 && (up > 0 || down > 0)) {
        observe({ peer, key, start: previous.timestamp, end: timestamp, endpoint: pair.endpoint,
          up, down, redacted: pair.redacted });
      }
    }
  }
}

function indexRouterRows(report, client) {
  const samples = new Map(report.traffic_evidence.flow_samples.map(sample => [sample.sample_id, sample]));
  const endpoints = new Map();
  for (const row of report.traffic_facts) {
    if (row?.evidence_level !== "flow_sample" || row.protocol !== "udp" || unicast(row.client_ip) !== client) continue;
    const address = unicast(row.destination_ip);
    const port = /^\d{1,5}$/.test(row.destination_port) ? Number(row.destination_port) : 0;
    const end = time(row.event_ts_utc);
    if (!address || port < 1 || port > 65535 || !Number.isFinite(end)) continue;
    const key = `${address}|${port}`;
    const sample = samples.get(row.sample_id);
    const birth = sample?.connection_start_utc ? time(sample.connection_start_utc) : -Infinity;
    if (!endpoints.has(key)) endpoints.set(key, []);
    endpoints.get(key).push({ row, sample, birth, end });
  }
  return endpoints;
}

export function analyzeTrafficWebrtc(report, dumpText, scope, { since = -Infinity } = {}) {
  if (report?.schema_version !== 3 || !Array.isArray(report.traffic_facts) ||
      !Array.isArray(report.traffic_evidence?.flow_samples) || !Array.isArray(report.traffic_evidence.dns_queries)) {
    throw new Error("Expected traffic-facts v3 with evidence");
  }
  const client = unicast(scope?.clientIp), scopedOrigin = origin(scope?.origin);
  if (!client || !scopedOrigin || scopedOrigin !== scope.origin) throw new Error("Invalid WebRTC scope");
  const eligible = possibleP2pVideoFactIds(report, { since });
  const endpoints = indexRouterRows(report, client);
  const matches = new Map();
  const competingFacts = new Set();
  browserIntervals(dumpText, client, scopedOrigin, interval => {
    const rows = endpoints.get(interval.endpoint) ?? [];
    if (!interval.peer.scoped) {
      // The router groups by remote tuple. It has no local port to disambiguate origins.
      for (const { row, birth, end } of rows) {
        if (eligible.has(row.fact_id) && interval.start < end && interval.end > Math.max(end - POLL_MS, birth)) {
          competingFacts.add(row.fact_id);
        }
      }
      return;
    }
    if (interval.start < since) return;
    let candidate;
    for (const item of rows) {
      if (!(interval.start > item.end - POLL_MS && interval.end <= item.end) || interval.end <= item.birth) continue;
      if (candidate) return; // Check tuple ambiguity before the P2P gate or byte budget.
      candidate = item;
    }
    if (!candidate) return;
    const { row, sample, birth } = candidate;
    // Eligibility already verifies the directional counters against the source sample.
    if (!(interval.start >= birth) || !eligible.has(row.fact_id) || row.connections !== 1 ||
        sample?.connections !== 1 || row.accounting_status !== "ok" || row.byte_confidence !== "observed" ||
        row.allocation_basis !== "observed_delta") return;
    const match = matches.get(row.fact_id) ?? { row, peer: interval.peer, key: interval.key,
      up: 0, down: 0, intervals: 0, redacted: 0, end: -Infinity };
    match.conflict ||= match.peer !== interval.peer || match.key !== interval.key || interval.start < match.end ||
      interval.up > row.bytes_up - match.up || interval.down > row.bytes_down - match.down;
    if (!match.conflict) {
      match.up += interval.up;
      match.down += interval.down;
      match.end = interval.end;
      match.intervals++;
      match.redacted += Number(interval.redacted);
    }
    matches.set(row.fact_id, match);
  });
  const result = {
    diagnosticOnly: true, matchedFacts: 0, matchedStatsIntervals: 0, redactedLocalAddressIntervals: 0,
    correlationConfidence: null, browserPayloadBytes: { up: 0, down: 0 }, routerFlowBytes: { up: 0, down: 0 },
  };
  for (const match of matches.values()) {
    if (match.conflict || !match.peer.scoped || competingFacts.has(match.row.fact_id)) continue;
    result.matchedFacts++;
    result.matchedStatsIntervals += match.intervals;
    result.redactedLocalAddressIntervals += match.redacted;
    result.browserPayloadBytes.up += match.up;
    result.browserPayloadBytes.down += match.down;
    result.routerFlowBytes.up += match.row.bytes_up;
    result.routerFlowBytes.down += match.row.bytes_down;
  }
  if (![...Object.values(result.browserPayloadBytes), ...Object.values(result.routerFlowBytes)].every(counter)) {
    throw new Error("WebRTC totals out of range");
  }
  if (result.matchedFacts) result.correlationConfidence = result.redactedLocalAddressIntervals
    ? "operator_scope_tuple_time" : "client_ip_tuple_time";
  return result;
}
