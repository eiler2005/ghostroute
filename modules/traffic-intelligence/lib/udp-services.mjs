import { BlockList, isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { matchesObservedFlowSample } from "./traffic-coverage.mjs";
import { indexTrafficNames, qualifiedName, streamProof } from "./traffic-name-evidence.mjs";
import { classifyAppFamily } from "./app-family.mjs";

const MONTH = 30 * 86400_000;
const MAX_ROWS = 100_000;
const SERVICES = ["zoom", "teams"];
const totals = () => ({ samples: 0, bytes: 0, upBytes: 0, downBytes: 0 });
const unavailable = status => ({ diagnosticOnly: true, available: false, status, confidence: null,
  all: null, byService: null, unknown: null, ambiguous: null });

function ranges(prefixes) {
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.length > 512) return null;
  const list = new BlockList();
  for (const prefix of prefixes) {
    if (typeof prefix !== "string" || prefix.length > 18) return null;
    const [address, bits, extra] = prefix.split("/");
    if (extra !== undefined || !isIPv4(address) || !/^(?:1[2-9]|2\d|3[0-2])$/.test(bits)) return null;
    const value = address.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
    if (value % 2 ** (32 - Number(bits))) return null;
    list.addSubnet(address, Number(bits));
  }
  return list;
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  const canonical = value.length === 20 ? value.replace("Z", ".000Z") : value;
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

function indexUnique(rows, key) {
  const index = new Map();
  for (const row of rows) {
    const id = row?.[key];
    if (typeof id !== "string" || !id || id.length > 128) continue;
    index.set(id, index.has(id) ? null : row);
  }
  return index;
}

// A conflicting delta must exclude the whole stream, including when a
// subsequent poll no longer carries the earlier explicit or ambiguous name.
function streamIndex(samples, factSamples, factIds, sampleIds, since, until, now, names) {
  const streams = new Map();
  for (const sample of samples) {
    const key = sample?.stream_key;
    if (sample?.proto !== "udp" || typeof key !== "string" || !/^[a-f0-9]{16}$/.test(key)) continue;
    const time = timestamp(sample.ts);
    if (time >= since && time <= until && !streams.has(key)) streams.set(key, { stamps: new Map() });
  }
  for (const sample of samples) {
    const stream = streams.get(sample?.stream_key);
    if (!stream || stream.invalid) continue;
    const row = factSamples.get(sample.sample_id);
    if (!row || factIds.get(row.fact_id) !== row || sampleIds.get(sample.sample_id) !== sample ||
        sample.connections !== 1 || !eligible(row, sample, now, false, names)) {
      stream.invalid = true;
      continue;
    }
    const identity = JSON.stringify([row.client_key, sample.client_ip, sample.remote_ip, String(sample.remote_port),
      timestamp(sample.connection_start_utc), sample.connection_name, sample.name_observed_utc]);
    stream.named = !!row.dns_qname;
    const stamp = timestamp(sample.ts);
    stream.identity ??= identity;
    if (identity !== stream.identity || stream.stamps.has(stamp)) stream.invalid = true;
    stream.stamps.set(stamp, row);
  }
  return streams;
}

const noCandidates = domains => domains == null || Array.isArray(domains) && !domains.length;

function eligible(row, sample, now, grouped = false, names = null) {
  const port = sample.remote_port;
  if (!isIPv4(sample.client_ip) || !isIPv4(sample.remote_ip) ||
      !(typeof port === "string" || Number.isSafeInteger(port)) ||
      !/^[1-9]\d{0,4}$/.test(String(port)) || Number(port) > 65535 ||
      row.evidence_level !== "flow_sample" || row.protocol !== "udp" ||
      row.traffic_class !== "client" || !noCandidates(row.dns_candidate_domains) ||
      row.connection_host || row.sni || sample.connection_host || sample.sni ||
      sample.candidate_digest || sample.candidate_descriptor ||
      sample.dns_qname || !noCandidates(sample.dns_candidate_domains) ||
      !matchesObservedFlowSample(row, sample)) return false;
  if (["inbound", "managed_udp_drop", "dns_policy", "dhcp"].includes(sample.route_basis) ||
      ["route_source", "route_basis", "matched_ipset"].some(key => row[key] !== sample[key])) return false;
  const stamp = timestamp(sample.ts), born = timestamp(sample.connection_start_utc);
  if (!(stamp <= now && stamp >= now - MONTH)) return false;
  if (!grouped && !(born >= now - MONTH && born <= stamp)) return false;
  if (row.evidence_json !== undefined) {
    if (typeof row.evidence_json !== "string" || row.evidence_json.length > 65536) return false;
    try {
      if (!isDeepStrictEqual(JSON.parse(row.evidence_json).sample, sample)) return false;
    } catch {
      return false;
    }
  }
  if (!row.dns_qname) return row.dns_status === "no_match" && row.destination_kind === "ip" &&
    row.destination === row.destination_ip && !row.dns_link_id &&
    !sample.connection_name && !sample.name_source && !sample.name_observed_utc;
  if (grouped || !names || row.destination !== row.dns_qname) return false;
  try {
    return streamProof(sample, "dns_answer", row.dns_qname) &&
      qualifiedName(row, sample, names.byLinkId.get(row.dns_link_id), names.byAnswerId);
  } catch {
    return false;
  }
}

function groupNames({ dns_links: links, traffic_evidence: { flow_poll_counts: counts, dns_queries: answers, flow_samples: samples } }) {
  if (!Array.isArray(counts) || !counts.length || counts.length > 9 ||
      !Array.isArray(answers) || !Array.isArray(links) || answers.length > MAX_ROWS || links.length > MAX_ROWS ||
      !samples.some(s => s?.proto === "udp" && s.connections > 1)) return null;
  try {
    return indexTrafficNames(links, answers);
  } catch {
    return null;
  }
}

// A multi-connection delta has one endpoint but deliberately has no
// stream proof. Never use it to identify an individual connection.
function endpointGroups(report, factSamples, factIds, sampleIds, since, until, now, streams, names) {
  const confirmed = new Map();
  if (!names) return confirmed;
  const { flow_samples: samples, flow_poll_counts: counts } = report.traffic_evidence;
  const polls = new Map();
  for (const receipt of counts) {
    const stamp = timestamp(receipt?.ts);
    if (!Number.isSafeInteger(stamp) || polls.has(stamp) || !Number.isSafeInteger(receipt.facts) ||
        receipt.facts < 1 || receipt.facts > 2400) return confirmed;
    polls.set(stamp, { expected:receipt.facts, rows:0, endpoints:new Map() });
  }
  for (const sample of samples) {
    const stamp = timestamp(sample?.ts);
    const poll = polls.get(stamp);
    if (!poll || stamp < since || stamp > until || poll.invalid) continue;
    const row = factSamples.get(sample.sample_id);
    if (++poll.rows > poll.expected || !row || factIds.get(row.fact_id) !== row ||
        sampleIds.get(sample.sample_id) !== sample || !isIPv4(sample.client_ip) || !isIPv4(sample.remote_ip) ||
        !["string", "number"].includes(typeof sample.remote_port) ||
        !/^[1-9]\d{0,4}$/.test(String(sample.remote_port)) || !matchesObservedFlowSample(row, sample)) {
      poll.invalid = true;
      continue;
    }
    if (sample.proto !== "udp") continue;
    const id = [sample.client_ip, sample.remote_ip, sample.remote_port].join("|");
    if (!poll.endpoints.has(id)) poll.endpoints.set(id, []);
    poll.endpoints.get(id).push(sample);
  }
  for (const poll of polls.values()) {
    if (poll.invalid || poll.rows !== poll.expected) continue;
    for (const peers of poll.endpoints.values()) {
      if (peers.length < 2) continue;
      const groups = peers.filter(s => s.connections !== 1);
      if (groups.length !== 1) continue;
      const group = groups[0], row = factSamples.get(group.sample_id);
      if (group.source !== "conntrack_connection_delta" || !Number.isSafeInteger(group.connections) ||
          group.connections < 2 || group.connections > group.total_bytes || group.stream_key !== undefined ||
          group.connection_start_utc !== undefined || !eligible(row, group, now, true)) continue;
      const service = corroboration(group, peers, factSamples, names, streams);
      if (service) confirmed.set(group, service);
    }
  }
  return confirmed;
}

function corroboration(group, peers, facts, names, streams) {
  let service;
  for (const peer of peers) {
    if (peer === group) continue;
    const row = facts.get(peer.sample_id);
    const stream = streams.get(peer.stream_key);
    if (!stream || stream.invalid ||
        row.traffic_class !== "client" || row.client_key !== facts.get(group.sample_id).client_key ||
        ["route_source", "route_basis", "matched_ipset"].some(k => row[k] !== peer[k] || peer[k] !== group[k])) return;
    if (!stream.named) continue;
    const family = classifyAppFamily(row.dns_qname).app_family;
    if (!["Zoom", "Microsoft Teams"].includes(family) || (service && family !== service)) return;
    service = family;
  }
  if (!service) return;
  const answers = names.byPeer.get(JSON.stringify([group.client_ip, group.remote_ip])) || [];
  if (answers.length > 128 || answers.some(answer => classifyAppFamily(answer.domain).app_family !== service)) return;
  return service === "Zoom" ? "zoom" : "teams";
}

function add(target, row) {
  target.samples++;
  target.bytes += row.bytes;
  target.upBytes += row.bytes_up;
  target.downBytes += row.bytes_down;
}

// Reuse validated stream membership. Poll overlap is an observation about
// the sample window, never proof of a particular service or socket lifetime.
function repeatedBehavior(streams, since, until) {
  const result = { confidence: "low", streams: 0, ...totals(),
    twoWayStreams: 0, oneWayStreams: 0, mixedStreams: 0,
    streamIntervals: 0, dominantIntervalBytes: 0, maxSpanSeconds: 0, peakPollStreams: 0 };
  const polls = new Map();
  for (const stream of streams.values()) {
    if (stream.invalid || stream.named || stream.stamps.size < 2) continue;
    let first = Infinity, last = -Infinity;
    const channels = new Set();
    for (const [stamp, row] of stream.stamps) {
      if (stamp < since || stamp > until) continue;
      channels.add(row.channel);
      first = Math.min(first, stamp);
      last = Math.max(last, stamp);
    }
    if (channels.size !== 1 || last - first < 300_000) continue;
    const intervals = new Map();
    let busiest = 0, up = false, down = false, twoWay = true;
    for (const [stamp, row] of stream.stamps) {
      if (stamp < first || stamp > last) continue;
      add(result, row);
      up ||= row.bytes_up > 0;
      down ||= row.bytes_down > 0;
      twoWay &&= row.bytes_up > 0 && row.bytes_down > 0;
      const interval = Math.floor(stamp / 300_000);
      const bytes = (intervals.get(interval) || 0) + row.bytes;
      intervals.set(interval, bytes);
      busiest = Math.max(busiest, bytes);
      const key = JSON.stringify([stamp, row.channel, row.client_key, row.client_ip,
        row.destination_ip, String(row.destination_port)]);
      const count = (polls.get(key) || 0) + 1;
      polls.set(key, count);
      result.peakPollStreams = Math.max(result.peakPollStreams, count);
    }
    result.streams++;
    if (twoWay) result.twoWayStreams++;
    else if (up !== down) result.oneWayStreams++;
    else result.mixedStreams++;
    result.streamIntervals += intervals.size;
    result.dominantIntervalBytes += busiest;
    result.maxSpanSeconds = Math.max(result.maxSpanSeconds, (last - first) / 1000);
  }
  return result.streams ? result : undefined;
}

// Estimates are disjoint from named destinations. Unknown includes ambiguous
// ranges and one-direction intervals with otherwise valid unnamed evidence.
export function udpServices(report, catalog, { now = Date.now(), since = now - MONTH, until = now } = {}) {
  if (!catalog) return unavailable("catalog_missing");
  if (![now, since, until].every(Number.isSafeInteger) || since < now - MONTH || until > now || since > until) {
    return unavailable("window_invalid");
  }
  const { reviewedAt, expiresAt } = catalog;
  if (![reviewedAt, expiresAt].every(Number.isSafeInteger) || reviewedAt <= 0 ||
      expiresAt <= reviewedAt || expiresAt - reviewedAt > 7 * 86400_000) return unavailable("catalog_invalid");
  if (now < reviewedAt || now >= expiresAt) return unavailable("catalog_stale");
  const zoom = ranges(catalog.zoom), teams = ranges(catalog.teams);
  if (!zoom || !teams) return unavailable("catalog_invalid");
  const facts = report?.traffic_facts, samples = report?.traffic_evidence?.flow_samples;
  if (report?.schema_version !== 3 || !Array.isArray(facts) || !Array.isArray(samples)) return unavailable("report_invalid");
  if (facts.length > MAX_ROWS || samples.length > MAX_ROWS) return unavailable("report_limit");
  const all = totals(), unknown = totals(), ambiguous = totals();
  const byService = Object.fromEntries(SERVICES.map(service => [service, totals()]));
  const factIds = indexUnique(facts, "fact_id"), factSamples = indexUnique(facts, "sample_id");
  const sampleIds = indexUnique(samples, "sample_id");
  const names = groupNames(report);
  const streams = streamIndex(samples, factSamples, factIds, sampleIds, since, until, now, names);
  let groups;
  try {
    groups = endpointGroups(report, factSamples, factIds, sampleIds, since, until, now, streams, names);
  } catch {
    // Invalid optional name evidence must not hide independent single streams.
    groups = new Map();
  }
  const grouped = totals();
  for (const sample of samples) {
    const group = groups.get(sample);
    const stream = streams.get(sample?.stream_key);
    if (!group && (!stream || stream.invalid || stream.named)) continue;
    const stamp = timestamp(sample.ts);
    if (stamp < since || stamp > until) continue;
    const row = factSamples.get(sample.sample_id);
    const port = Number(row.destination_port);
    const zoomMedia = port === 3478 || port === 3479 || (port >= 8801 && port <= 8810);
    const teamsMedia = port >= 3478 && port <= 3481;
    if (!zoomMedia && !teamsMedia) {
      if (!group) add(unknown, row);
      continue;
    }
    const inZoom = zoom.check(row.destination_ip), inTeams = teams.check(row.destination_ip);
    if (!group && inZoom && inTeams) add(ambiguous, row);
    const service = inZoom && !inTeams && zoomMedia ? "zoom" : inTeams && !inZoom && teamsMedia ? "teams" : null;
    if (group && group !== service) continue;
    if (!service || !row.bytes_up || !row.bytes_down) {
      if (!group) add(unknown, row);
      continue;
    }
    add(all, row);
    if (group) add(grouped, row);
    add(byService[service], row);
  }
  if (!Number.isSafeInteger(all.bytes + unknown.bytes)) return unavailable("report_invalid");
  const behavior = repeatedBehavior(streams, since, until);
  return { diagnosticOnly: true, available: true, status: "ok", confidence: "medium", all, byService, unknown, ambiguous,
    ...(grouped.samples && { grouped }), ...(behavior && { behavior }) };
}
