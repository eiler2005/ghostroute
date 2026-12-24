import { BlockList, isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { matchesObservedFlowSample } from "./traffic-coverage.mjs";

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
function streamIndex(samples, factSamples, factIds, sampleIds, since, until, now) {
  const streams = new Map();
  for (const sample of samples) {
    const key = sample?.stream_key;
    if (sample?.proto !== "udp" || typeof key !== "string" || !/^[a-f0-9]{16}$/.test(key)) continue;
    const time = timestamp(sample.ts);
    if (time >= since && time <= until) streams.set(key, { stamps: new Set() });
  }
  for (const sample of samples) {
    const stream = streams.get(sample?.stream_key);
    if (!stream || stream.invalid) continue;
    const row = factSamples.get(sample.sample_id);
    const port = sample.remote_port;
    if (!row || factIds.get(row.fact_id) !== row || sampleIds.get(sample.sample_id) !== sample ||
        !isIPv4(sample.client_ip) || !isIPv4(sample.remote_ip) ||
        !(typeof port === "string" || Number.isSafeInteger(port)) ||
        !/^[1-9]\d{0,4}$/.test(String(port)) || Number(port) > 65535 || !eligible(row, sample, now)) {
      stream.invalid = true;
      continue;
    }
    const identity = [sample.client_ip, sample.remote_ip, port, timestamp(sample.connection_start_utc)].join("|");
    const stamp = timestamp(sample.ts);
    stream.identity ??= identity;
    if (identity !== stream.identity || stream.stamps.has(stamp)) stream.invalid = true;
    stream.stamps.add(stamp);
  }
  return streams;
}

const noCandidates = domains => domains == null || Array.isArray(domains) && !domains.length;

function eligible(row, sample, now) {
  if (!sample || row.evidence_level !== "flow_sample" || row.protocol !== "udp" ||
      row.traffic_class !== "client" || row.dns_status !== "no_match" || row.destination_kind !== "ip" ||
      row.destination !== row.destination_ip || row.dns_qname || row.dns_link_id || !noCandidates(row.dns_candidate_domains) ||
      row.connection_host || row.sni || sample.connection_name || sample.connection_host || sample.sni ||
      sample.name_source || sample.name_observed_utc || sample.candidate_digest || sample.candidate_descriptor ||
      sample.dns_qname || !noCandidates(sample.dns_candidate_domains) || sample.connections !== 1 ||
      !matchesObservedFlowSample(row, sample)) return false;
  if (["inbound", "managed_udp_drop", "dns_policy", "dhcp"].includes(sample.route_basis) ||
      ["route_source", "route_basis", "matched_ipset"].some(key => row[key] !== sample[key])) return false;
  const stamp = timestamp(sample.ts), born = timestamp(sample.connection_start_utc);
  if (!(stamp <= now && born >= now - MONTH && born <= stamp)) return false;
  if (row.evidence_json !== undefined) {
    if (typeof row.evidence_json !== "string" || row.evidence_json.length > 65536) return false;
    try {
      if (!isDeepStrictEqual(JSON.parse(row.evidence_json).sample, sample)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function add(target, row) {
  target.samples++;
  target.bytes += row.bytes;
  target.upBytes += row.bytes_up;
  target.downBytes += row.bytes_down;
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
  const streams = streamIndex(samples, factSamples, factIds, sampleIds, since, until, now);
  for (const sample of samples) {
    const stream = streams.get(sample?.stream_key);
    if (!stream || stream.invalid) continue;
    const stamp = timestamp(sample.ts);
    if (stamp < since || stamp > until) continue;
    const row = factSamples.get(sample.sample_id);
    const port = Number(row.destination_port);
    const zoomMedia = port === 3478 || port === 3479 || (port >= 8801 && port <= 8810);
    const teamsMedia = port >= 3478 && port <= 3481;
    if (!zoomMedia && !teamsMedia) {
      add(unknown, row);
      continue;
    }
    const inZoom = zoom.check(row.destination_ip), inTeams = teams.check(row.destination_ip);
    if (inZoom && inTeams) add(ambiguous, row);
    const service = inZoom && !inTeams && zoomMedia ? "zoom" : inTeams && !inZoom && teamsMedia ? "teams" : null;
    if (!service || !row.bytes_up || !row.bytes_down) {
      add(unknown, row);
      continue;
    }
    add(all, row);
    add(byService[service], row);
  }
  if (!Number.isSafeInteger(all.bytes + unknown.bytes)) return unavailable("report_invalid");
  return { diagnosticOnly: true, available: true, status: "ok", confidence: "medium", all, byService, unknown, ambiguous };
}
