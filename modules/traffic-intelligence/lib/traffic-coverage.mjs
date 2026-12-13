import { BlockList, isIP } from "node:net";
import { classifyAppFamily, hasConnectionHost, isClientFacingAppFamily } from "./app-family.mjs";

function percent(part, whole) {
  return whole ? Math.round(part * 1000 / whole) / 10 : null;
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

// Analyze one v3 report. Both stages use the same flow population. Counter
// intervals, query counts and service guesses cannot supply domain bytes.
export function trafficCoverage(report, { since = -Infinity, ranges } = {}) {
  if (report.schema_version !== 3 || !Array.isArray(report.traffic_facts)) {
    throw new Error("Expected a traffic-facts v3 report");
  }
  const answers = report.traffic_evidence?.dns_queries;
  const samples = report.traffic_evidence?.flow_samples;
  const byId = samples && new Map(samples.map(sample => [sample.sample_id, sample]));
  const unnamed = { shared: 0, rejected: 0, noStart: 0, noNameAtStart: 0, unavailable: 0 };
  const transport = { tcp: 0, udp: 0, other: 0 };
  const addresses = new Set(answers?.map(row => row.answer_ip).filter(Boolean));
  // An answer anywhere in the report is diagnostic only. It can be too late,
  // stale or shared. Never use this index to grant a name to a connection.
  const clientAnswers = new Set();
  for (const answer of answers ?? []) {
    if (answer.client_ip && answer.answer_ip && answer.event_type === "answer" && answer.status === "ok") {
      clientAnswers.add(JSON.stringify([answer.client_ip, answer.answer_ip]));
    }
  }
  const udpByClient = new Map();
  let largestUdp = 0, udpWithoutStart = 0, udpWithoutAnswer = 0;
  const rows = report.traffic_facts.filter(row =>
    row.evidence_level === "flow_sample" && row.bytes > 0 && Date.parse(row.event_ts_utc) >= since
  ).sort((a, b) => Date.parse(a.event_ts_utc) - Date.parse(b.event_ts_utc)
    || Number(Boolean(b.dns_qname)) - Number(Boolean(a.dns_qname)));
  const seen = new Set();
  const anchors = new Map();
  let total = 0, named = 0, exact = 0, continued = 0, shared = 0, noAnswer = 0, apps = 0, estimated = 0;
  let hosts = 0, hostApps = 0, consensus = 0;
  let withStart = 0, namedAtStart = 0, completeSamples = Boolean(byId);
  // Process named observations before estimates at the same poll timestamp.
  for (const row of rows) {
    if (!row.fact_id || !Number.isSafeInteger(row.bytes)) throw new Error("Invalid flow fact");
    if (seen.has(row.fact_id)) continue;
    seen.add(row.fact_id);
    total += row.bytes;
    // Background transfers keep their full byte volume and any proved name.
    // They cannot identify client app use, including via a shared DNS set.
    const service = row.traffic_class === "service_background" || row.traffic_class === "service_system";
    const sample = byId?.get(row.sample_id);
    if (!sample) completeSamples = false;
    const knownStart = sample?.connections === 1 && sample.connection_start_utc &&
      Date.parse(sample.connection_start_utc) <= Date.parse(row.event_ts_utc);
    if (knownStart) withStart += row.bytes;
    const key = ranges && JSON.stringify([row.channel, row.client_key, row.client_ip]);
    if (row.destination_kind !== "domain" || !row.dns_qname || isIP(row.dns_qname) ||
        !["exact", "approximate_ts"].includes(row.dns_status)) {
      if (row.dns_status === "shared") shared += row.bytes;
      else if (answers && !addresses.has(row.destination_ip)) noAnswer += row.bytes;
      if (hasConnectionHost(row)) {
        hosts += row.bytes;
        if (knownStart) namedAtStart += row.bytes;
        if (!service && isClientFacingAppFamily(classifyAppFamily(row))) hostApps += row.bytes;
      } else {
        const reason = row.dns_status === "shared" ? "shared" : !sample ? "unavailable"
          : sample.name_source === "invalid" ? "rejected" : !sample.connection_start_utc ? "noStart"
          : sample.name_source ? "rejected" : "noNameAtStart";
        unnamed[reason] += row.bytes;
        transport[["tcp", "udp"].includes(row.protocol) ? row.protocol : "other"] += row.bytes;
        if (row.protocol === "udp") {
          if (!knownStart) udpWithoutStart += row.bytes;
          if (!clientAnswers.has(JSON.stringify([row.client_ip, row.destination_ip]))) udpWithoutAnswer += row.bytes;
          if (row.client_ip) {
            const device = JSON.stringify([row.channel, row.client_key || row.client_ip]);
            const volume = (udpByClient.get(device) || 0) + row.bytes;
            udpByClient.set(device, volume);
            largestUdp = Math.max(largestUdp, volume);
          }
        }
        if (!service && row.dns_status === "shared" && classifyAppFamily(row).app_source === "dns_consensus") {
          consensus += row.bytes;
        }
      }
      if (!service && possibleMeeting(row, ranges, anchors.get(key))) estimated += row.bytes;
      continue;
    }
    named += row.bytes;
    if (knownStart) namedAtStart += row.bytes;
    const strong = row.dns_status === "exact" && row.dns_link_confidence === "high";
    if (strong) exact += row.bytes;
    if (row.dns_status === "approximate_ts" && row.dns_link_confidence === "medium" && row.evidence_json) {
      const evidence = typeof row.evidence_json === "string" ? JSON.parse(row.evidence_json) : row.evidence_json;
      if (evidence.dns_link_type === "connection_start") continued += row.bytes;
    }
    if (service) continue;
    const app = classifyAppFamily({dns_qname: row.dns_qname, sni: row.sni, connection_host: row.connection_host});
    if (app.app_source !== "app_family_catalog" || !isClientFacingAppFamily(app)) continue;
    apps += row.bytes;
    if (ranges && strong && app.app_family === "Zoom" && row.client_ip) {
      anchors.set(key, Date.parse(row.event_ts_utc));
    }
  }
  // Each fact belongs to at most one source. A consensus identifies an app
  // without identifying a destination and cannot increase either name ratio.
  const identified = named + hosts;
  const identifiedApps = apps + hostApps;
  const attributed = identifiedApps + consensus;
  return {
    firstSampleUtc: rows[0]?.event_ts_utc ?? null,
    lastSampleUtc: rows.at(-1)?.event_ts_utc ?? null,
    samples: seen.size, flowBytes: total,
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
