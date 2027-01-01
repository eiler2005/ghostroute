import { isDeepStrictEqual } from "node:util";
import { unmatchedCatalogBucket } from "./app-family.mjs";
import { checkTrafficQuality } from "./traffic-quality.mjs";
import { trafficDetails } from "./traffic-details.mjs";
import { indexTrafficNames, streamProof, validName } from "./traffic-name-evidence.mjs";
import { balanced, byteFields, clippedVolume, ratios, slot, sumBytes } from "./release-quality/criteria.mjs";
import { releaseVersions } from "./release-quality/versions.mjs";
import { checkServiceHints, serviceObserver, serviceReport } from "./service-hints.mjs";
import { startServicePoll, recordService, recordUnidentifiedUdp, serviceHourReport } from "./service-hour.mjs";

const day = 86_400_000;
const byVolume = (a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name);
const pct = n => n === null ? null : Math.round(n * 100) / 100;
function metrics(flowBytes, namedBytes, appBytes) {
  const values = ratios({ flowBytes, namedBytes, appBytes });
  return { domainPct: pct(values.domains), appPct: pct(values.applications), appTotalPct: pct(values.appTotal) };
}

// c is a subset of named, unmatched bytes. These scenarios never change the ledger.
export function sensitivity({ flowBytes: f, namedBytes: h, appBytes: a }, c) {
  if (![f,h,a,c].every(x => Number.isSafeInteger(x) && x >= 0) || h > f || c > h - a) throw new RangeError();
  return { observed: metrics(f, h, a), withoutCandidate: metrics(f - c, h - c, a),
    ifConfirmed: metrics(f, h, a + c) };
}

const emptyReasons = () => ({ shared: 0, rejected: 0, noStart: 0, noNameAtStart: 0 });
const emptySignals = () => ({ noPeerAnswerBytes: 0, ambiguousAnswerBytes: 0, priorOnlyBytes: 0,
  fullUdpBytes: 0, fullUdpNoClientAnswerBytes: 0, fullUdpProbeBytes: 0, tcpTlsProbeBytes: 0,
  earlierStreamBytes: 0, unrankedBytes: 0 });

const emptyEvidence = () => ({ tcpCarriedBytes: 0, fullUdpNoPeerBytes: 0, fullUdpOnePeerBytes: 0,
  fullUdpConflictBytes: 0, fullUdpOutsideBytes: 0, fullUdpDnsBytes: 0, fullUdpHostBytes: 0 });

function stream(row, sample) {
  if (!row.client_key || !sample.connection_start_utc || sample.connections !== 1 ||
      !/^[a-f0-9]{16}$/.test(sample.stream_key) || !(Date.parse(sample.connection_start_utc) <= Date.parse(sample.ts))) return;
  return JSON.stringify([row.channel, row.client_key, row.client_ip, row.protocol, row.destination_ip,
    row.destination_port, sample.stream_key, sample.connection_start_utc]);
}

// Only the checked export lives in memory. Carry a proven name for one
// adjacent TCP observation, never from a DNS hint or a carried name.
function connectionEvidence(rawRows, byPeer) {
  const originals = new Map(rawRows.map(row => [row.sample_id, row]));
  const streams = new Map();
  function observe(point, row, sample, full, key, named) {
    const evidence = point.evidence;
    const host = named && streamProof(sample, "flow_host", row.connection_host);
    if (full && row.protocol === "udp" && named) {
      evidence[host ? "fullUdpHostBytes" : "fullUdpDnsBytes"] += row.bytes;
      return;
    }
    if (!(key && row.protocol === "tcp") && !(full && row.protocol === "udp")) return;
    if (key && streams.get(key) === null) return;
    const answers = byPeer.get(JSON.stringify([row.client_ip, row.destination_ip])) ?? [];
    const birth = Date.parse(sample.connection_start_utc);
    const recent = new Set();
    for (const a of answers) {
      const age = birth - Date.parse(a.ts);
      if (age >= 0 && age <= 600_000 && validName(a.domain)) recent.add(a.domain.toLowerCase().replace(/\.$/, ""));
      if (recent.size > 1) break;
    }
    if (row.protocol === "udp") {
      const bucket = !answers.length ? "fullUdpNoPeerBytes" : !recent.size ? "fullUdpOutsideBytes" :
        recent.size > 1 ? "fullUdpConflictBytes" : "fullUdpOnePeerBytes";
      evidence[bucket] += row.bytes;
      return;
    }
    const original = originals.get(row.sample_id);
    const clean = !named && !sample.name_source && !sample.connection_name && !sample.name_observed_utc &&
      original.destination_kind === "ip" && original.destination === row.destination_ip &&
      original.dns_status === "no_match" && !original.dns_link_id && !original.sni &&
      !original.connection_host && !original.dns_qname && !original.dns_candidate_domains?.length &&
      ["conntrack_event_delta", "conntrack_connection_delta"].includes(sample.source);
    const name = host && validName(row.connection_host) && !row.dns_candidate_domains?.length
      ? row.connection_host.toLowerCase().replace(/\.$/, "") : null;
    if ((!name && !clean) || recent.size > 1) {
      streams.set(key, null);
      return;
    }
    const seq = streams.get(key) ?? [];
    seq.push({ point, birth, name, clean, peer: recent.values().next().value, bytes: row.bytes });
    streams.set(key, seq);
  }
  function finish() {
    for (const seq of streams.values()) {
      if (!seq || seq.length < 2) continue;
      seq.sort((a,b) => a.point.time - b.point.time);
      const names = new Set(seq.map(x => x.name).filter(Boolean));
      if (names.size !== 1) continue;
      const [name] = names;
      if (seq.some((x,i) => (i && seq[i-1].point.time === x.point.time) ||
          (x.peer && x.peer !== name))) continue;
      for (let i = 1; i < seq.length; i++) {
        const a = seq[i-1], b = seq[i];
        if (a.name && b.clean && b.point.time - b.birth <= 600_000 &&
            slot(b.point.time) === slot(a.point.time) + 1 &&
            Math.abs(b.point.time - a.point.time - 300_000) <= 30_000)
          b.point.evidence.tcpCarriedBytes += b.bytes;
      }
    }
  }
  return { observe, finish };
}

// A missing answer means absent from this export, not that a device never used DNS.
// An older reply is a ceiling for investigation, not evidence that its TTL is valid.
function describeMissing(point, row, sample, full, index, key, earlier) {
  const bytes = row.bytes, signals = point.signals;
  const reason = row.dns_status === "shared" ? "shared" : sample.name_source === "invalid" ? "rejected" :
    !sample.connection_start_utc ? "noStart" : sample.name_source ? "rejected" : "noNameAtStart";
  point.reasons[reason] += bytes;
  const protocol = row.protocol === "tcp" || row.protocol === "udp" ? row.protocol : "other";
  point.byTransport[protocol][reason] += bytes;
  const answers = index.byPeer.get(JSON.stringify([row.client_ip, row.destination_ip])) ?? [];
  if (!answers.length) signals.noPeerAnswerBytes += bytes;
  const fullUdp = full && row.protocol === "udp";
  if (fullUdp) {
    signals.fullUdpBytes += bytes;
    if (!index.clients.has(row.client_ip)) signals.fullUdpNoClientAnswerBytes += bytes;
  }
  if (!key || reason !== "noNameAtStart" || row.dns_status !== "no_match" || row.destination_kind !== "ip" ||
      row.dns_link_id || row.sni || row.connection_host || row.dns_qname || row.dns_candidate_domains?.length) return;
  const birth = Date.parse(sample.connection_start_utc);
  const recent = new Set(), older = new Set();
  for (const answer of answers) {
    const age = birth - Date.parse(answer.ts);
    if (age >= 0 && age <= 1_800_000 && validName(answer.domain)) {
      (age <= 600_000 ? recent : older).add(answer.domain.toLowerCase().replace(/\.$/, ""));
    }
  }
  if (recent.size > 1) {
    signals.ambiguousAnswerBytes += bytes;
    return;
  }
  if (!recent.size && older.size === 1) signals.priorOnlyBytes += bytes;
  const anchor = earlier.get(key);
  if (anchor && anchor.time < point.time && (!recent.size || recent.has(anchor.name))) signals.earlierStreamBytes += bytes;
  if (String(row.destination_port) !== "443") return;
  if (fullUdp) signals.fullUdpProbeBytes += bytes;
  if (row.protocol === "tcp") signals.tcpTlsProbeBytes += bytes;
}

function trackName(point, row, sample, matched, app, key, earlier) {
  const name = (row.dns_qname || row.connection_host).toLowerCase().replace(/\.$/, "");
  if (key && validName(name)) {
    const prior = earlier.get(key);
    earlier.set(key, prior === undefined ? { name, time: point.time } : prior?.name === name ? prior : null);
  }
  if (matched || unmatchedCatalogBucket(name, app, row.traffic_class) !== "gapBytes") return;
  if (!validName(name) || (row.sni && row.sni !== name)) {
    point.signals.unrankedBytes += row.bytes;
    return;
  }
  const item = point.names.get(name) ?? { name, bytes: 0, hostBytes: 0, tcpBytes: 0, udpBytes: 0 };
  item.bytes += row.bytes;
  if (streamProof(sample, "flow_host", row.connection_host || row.dns_qname)) item.hostBytes += row.bytes;
  if (row.protocol === "tcp") item.tcpBytes += row.bytes;
  if (row.protocol === "udp") item.udpBytes += row.bytes;
  point.names.set(name, item);
}

// The sampler exports a rolling tail across midnight. Replay today's rows
// only after checking each older receipt against the same immutable ledger.
function currentReceipts(facts, verified) {
  const rows = facts.traffic_evidence.flow_poll_counts;
  const start = Date.parse(facts.window.start_ts_utc);
  const elapsed = Date.parse(facts.generated_at) - start;
  if (!Array.isArray(rows) || !rows.length || rows.length > 9 || !Number.isSafeInteger(start)) throw new Error();
  const receipts = new Map(), seen = new Set();
  for (const x of rows) {
    const time = Date.parse(x.ts);
    if (!Number.isSafeInteger(time) || seen.has(slot(time)) ||
        !Number.isSafeInteger(x.facts) || x.facts <= 0 || x.facts > 2400) throw new Error();
    seen.add(slot(time));
    if (time >= start) {
      receipts.set(time, x.facts);
      continue;
    }
    const proof = verified.get(slot(time));
    if (facts.window.period !== "today" || elapsed < 0 || elapsed >= 3600_000 ||
        start - time > 3600_000 || !proof || proof.time !== time || proof.facts !== x.facts ||
        !balanced(proof)) throw new Error();
  }
  return receipts;
}

// Reuse production's qualified rows and byte buckets. Never trust a copied name
// on a raw fact or compare observations made at different times.
function replay(facts, now, stopHintsAt, verified, hour, clipped = []) {
  const raw = facts.traffic_evidence;
  const samples = new Map(raw.flow_samples.map(s => [s.sample_id, s]));
  const index = indexTrafficNames(facts.dns_links, raw.dns_queries);
  if (!index || samples.size !== raw.flow_samples.length) throw new Error();
  index.clients = new Set([...index.byPeer.values()].map(list => list[0].client_ip));
  const points = new Map(), earlier = new Map(), details = trafficDetails();
  const evidence = connectionEvidence(facts.traffic_facts, index.byPeer);
  const eligible = facts.traffic_facts.filter(row => Date.parse(row.event_ts_utc) < stopHintsAt);
  const services = eligible.length ? serviceObserver(eligible, index.byPeer) : null;
  let point, sample, full, key;
  const result = checkTrafficQuality(facts, now, {
    ...details,
    observe(row, selected) {
      const time = Date.parse(row.event_ts_utc);
      if (!points.has(time)) points.set(time, { time, reasons: emptyReasons(), signals: emptySignals(), evidence: emptyEvidence(), names: new Map(),
        byTransport: { tcp: emptyReasons(), udp: emptyReasons(), other: emptyReasons() } });
      point = points.get(time);
      if (hour && !point.services) point.services = startServicePoll(hour, time);
      sample = samples.get(row.sample_id);
      full = selected;
      key = stream(row, sample);
      return details.observe(row, selected);
    },
    identified(row, matched, app) {
      details.identified(row, matched, app);
      if (point.services) recordService(point.services, row);
      evidence.observe(point, row, sample, full, key, true);
      trackName(point, row, sample, matched, app, key, earlier);
    },
    unnamed(row) {
      details.unnamed(row);
      if (point.services && full && row.protocol === "udp")
        recordUnidentifiedUdp(point.services, row, hour.catalog);
      evidence.observe(point, row, sample, full, key, false);
      describeMissing(point, row, sample, full, index, key, earlier);
      if (key && point.time < stopHintsAt) services.observe(row, sample, point.time);
    },
  });
  if (!result.coverage || result.reasons.some(r => !["low_volume", "poll_gap", "poll_limit"].includes(r))) throw new Error();
  const { polls } = details.finish(result.coverage, raw.observer_intervals, facts.generated_at);
  evidence.finish();
  const latest = polls.at(-1), tail = raw.flow_volume_receipt;
  if (tail !== undefined) {
    // Defer this diagnostic only after checking the exact published volume.
    // Never advance its clock or construct candidates from an incomplete poll.
    const expected = clippedVolume(tail, latest);
    if (!isDeepStrictEqual(clipped.filter(p => p.time === latest.time), [expected]) ||
        raw.flow_poll_counts.some(r => Date.parse(r.ts) >= latest.time)) throw new Error();
    return null;
  }
  const receipts = currentReceipts(facts, verified);
  const bounded = p => p.facts === 1200 || p.facts === 2400;
  if (result.reasons.includes("poll_limit")) {
    // The sampler remembers the last eight complete polls, so older proofs
    // can now precede the rolling export. Keep the midnight checks above.
    for (const time of receipts.keys()) if (time < polls[0].time) receipts.delete(time);
    for (const p of polls.filter(bounded)) {
      if (receipts.has(p.time) && receipts.get(p.time) !== p.facts) throw new Error();
      if (p === latest && !receipts.has(p.time)) throw new Error();
      receipts.delete(p.time);
    }
    if (bounded(latest)) return null;
  }
  const complete = polls.filter(p => !bounded(p));
  if (receipts.size !== complete.length) throw new Error();
  return complete.map(poll => {
    if (receipts.get(poll.time) !== poll.facts) throw new Error();
    const { reasons, signals, names, byTransport, services: breakdown } = points.get(poll.time);
    const sorted = [...names.values()].sort(byVolume);
    // Bound retention per poll, always account for the omitted tail.
    for (const omitted of sorted.slice(32)) signals.unrankedBytes += omitted.bytes;
    return { ...poll, reasons, signals, byTransport, evidence: points.get(poll.time).evidence, candidates: sorted.slice(0, 32),
      ...(breakdown ? { services: breakdown } : {}),
      ...(poll.time < stopHintsAt ? { serviceHints: services.finish(poll.time) } : {}) };
  });
}

function counts(values, template) {
  const keys = Object.keys(template);
  if (Object.keys(values).length !== keys.length ||
      !keys.every(k => Number.isSafeInteger(values[k]) && values[k] >= 0)) throw new Error();
  return keys.reduce((s,k) => s + values[k], 0);
}

const transportBytes = p => ({ tcp: p.tcpBytes, udp: p.udpBytes, other: p.flowBytes - p.tcpBytes - p.udpBytes });

function checkPoint(p) {
  if (!Number.isSafeInteger(p.time) || !balanced(p) || p.candidates.length > 32 ||
      counts(p.reasons, emptyReasons()) !== p.flowBytes - p.namedBytes) throw new Error();
  counts(p.signals, emptySignals());
  checkServiceHints(p);
  if (p.evidence !== undefined) {
    const e = p.evidence;
    counts(e, emptyEvidence());
    if (e.fullUdpNoPeerBytes + e.fullUdpOutsideBytes + e.fullUdpOnePeerBytes +
        e.fullUdpConflictBytes !== p.signals.fullUdpBytes ||
        e.fullUdpDnsBytes + e.fullUdpHostBytes > p.namedBytes ||
        e.fullUdpDnsBytes + e.fullUdpHostBytes + p.signals.fullUdpBytes > p.udpBytes ||
        e.tcpCarriedBytes > Math.min(p.tcpBytes, p.byTransport?.tcp.noNameAtStart ?? p.reasons.noNameAtStart)) throw new Error();
  }
  if (p.byTransport !== undefined) {
    const total = emptyReasons();
    for (const [key, bytes] of Object.entries(transportBytes(p))) {
      if (counts(p.byTransport[key], emptyReasons()) > bytes) throw new Error();
      add(total, p.byTransport[key]);
    }
    if (!isDeepStrictEqual(total, p.reasons)) throw new Error();
  }
  const s = p.signals;
  if (s.fullUdpProbeBytes > s.fullUdpBytes || s.fullUdpNoClientAnswerBytes > s.fullUdpBytes ||
      s.fullUdpBytes + s.tcpTlsProbeBytes > p.flowBytes - p.namedBytes ||
      s.noPeerAnswerBytes > p.flowBytes - p.namedBytes) throw new Error();
  let gap = s.unrankedBytes;
  const names = new Set();
  for (const c of p.candidates) {
    if (!validName(c.name) || names.has(c.name) ||
        ![c.bytes, c.tcpBytes, c.udpBytes, c.hostBytes].every(v => Number.isSafeInteger(v) && v >= 0) ||
        c.tcpBytes + c.udpBytes > c.bytes || c.hostBytes > c.bytes) throw new Error();
    names.add(c.name);
    gap += c.bytes;
  }
  if (gap !== p.gapBytes) throw new Error();
}

// A replay may refine attribution. Receipts, directional and transport volumes
// remain immutable. Keep only those fields for an excluded observation.
const measured = ["time", "facts", "flowBytes", "uploadBytes", "downloadBytes", "tcpBytes", "udpBytes"];
function exclusions(state) {
  const rows = state?.quarantine ?? [];
  if (!Array.isArray(rows) || rows.length > 288) throw new Error();
  const result = new Map();
  for (const row of rows) {
    const id = slot(row.time);
    if (result.has(id) || Object.keys(row).length !== measured.length ||
        !measured.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0) ||
        row.uploadBytes + row.downloadBytes !== row.flowBytes || row.tcpBytes + row.udpBytes > row.flowBytes)
      throw new Error();
    result.set(id, row);
  }
  return result;
}

export function updateOpportunities(facts, ledger, previous, now = Date.now(), stopHintsAt = Infinity, hour) {
  const versions = releaseVersions(facts.traffic_evidence.collector_metrics?.revision);
  const stamp = facts.generated_at;
  if (ledger.qualitySchemaVersion !== 1 || !Number.isSafeInteger(ledger.since) ||
      ledger.generatedAt !== stamp || !isDeepStrictEqual(ledger.versions, versions) ||
      Object.values(versions).includes("unknown") || (previous && (previous.schema !== 1 ||
        previous.generatedAt > stamp || !isDeepStrictEqual(versions, previous.versions) ||
        previous.since !== ledger.since))) throw new Error();
  const verified = new Map();
  for (const p of ledger.recent) {
    if (p.time < ledger.since || p.time <= now - day || p.verified !== true ||
        !isDeepStrictEqual(p.versions, versions)) continue;
    if (verified.has(slot(p.time))) throw new Error();
    verified.set(slot(p.time), p);
  }
  const slots = new Map(), quarantine = exclusions(previous);
  function proofFor(p) {
    const proof = verified.get(slot(p.time));
    if (!proof || !balanced(proof) || !measured.every(k => p[k] === proof[k])) throw new Error();
    return proof;
  }
  for (const [id, row] of quarantine) {
    if (row.time <= now - day || row.time < ledger.since) quarantine.delete(id);
    else proofFor(row);
  }
  for (const p of previous?.polls ?? []) {
    if (p.time <= now - day || p.time < ledger.since) continue;
    checkPoint(p);
    const id = slot(p.time), proof = proofFor(p);
    if (slots.has(id) || quarantine.has(id)) throw new Error();
    if (!byteFields.every(k => p[k] === proof[k])) {
      quarantine.set(id, Object.fromEntries(measured.map(k => [k, p[k]])));
    } else slots.set(id, p);
  }
  const fresh = replay(facts, now, stopHintsAt, verified, hour, ledger.clipped);
  if (fresh === null) return null;
  for (const p of fresh) {
    if (p.time <= now - day || p.time < ledger.since) continue;
    checkPoint(p);
    const id = slot(p.time), proof = proofFor(p);
    if (!byteFields.every(k => p[k] === proof[k])) throw new Error();
    // First observation fixes the DNS horizon. Later, shorter exports cannot
    // erase an answer or assign the same bytes to a different candidate.
    if (!quarantine.has(id) && !slots.has(id)) slots.set(id, p);
  }
  const polls = [...slots.values()].sort((a,b) => a.time - b.time).slice(-288);
  if (!polls.length || polls.at(-1).time !== fresh.at(-1).time) throw new Error();
  return { schema: 1, generatedAt: stamp, since: ledger.since, versions, polls,
    quarantine: [...quarantine.values()] };
}

function add(target, values) {
  for (const k of Object.keys(target)) target[k] += values[k];
}

export function opportunitiesReport(state, showNames = false, now = Date.now()) {
  const { polls, generatedAt } = state;
  if (state.schema !== 1 || !polls?.length || polls.length > 288 ||
      !Number.isFinite(Date.parse(generatedAt)) || Date.parse(generatedAt) > now + 30_000) throw new Error();
  const quarantine = exclusions(state);
  const reasons = emptyReasons(), signals = emptySignals(), names = new Map();
  const totals = sumBytes(polls);
  const evidence = emptyEvidence();
  let covered = 0;
  const group = () => ({ flowBytes: 0, unnamedBytes: 0, reasons: emptyReasons() });
  const transport = { polls: 0, tcp: group(), udp: group(), other: group() };
  if (!balanced(totals)) throw new Error();
  let last = -Infinity;
  for (const p of polls) {
    checkPoint(p);
    if (slot(p.time) <= last || quarantine.has(slot(p.time))) throw new Error();
    last = slot(p.time);
    add(reasons, p.reasons);
    add(signals, p.signals);
    if (p.evidence) {
      covered++;
      add(evidence, p.evidence);
    }
    if (p.byTransport) {
      transport.polls++;
      for (const [key, bytes] of Object.entries(transportBytes(p))) {
        transport[key].flowBytes += bytes;
        transport[key].unnamedBytes += counts(p.byTransport[key], emptyReasons());
        add(transport[key].reasons, p.byTransport[key]);
      }
    }
    for (const c of p.candidates) {
      const item = names.get(c.name) ?? { name: c.name, bytes: 0, hostBytes: 0, tcpBytes: 0, udpBytes: 0,
        slots: 0, peakBytes: 0, first: p.time };
      for (const k of ["bytes", "hostBytes", "tcpBytes", "udpBytes"]) item[k] += c[k];
      item.peakBytes = Math.max(item.peakBytes, c.bytes);
      item.last = p.time;
      item.slots++;
      names.set(c.name, item);
    }
  }
  const top = [...names.values()].sort(byVolume).slice(0, 10).map(({ name, ...item }) => ({
    ...item, ...(showNames ? { name } : {}), scenarios: sensitivity(totals, item.bytes),
  }));
  const probePool = signals.fullUdpProbeBytes + signals.tcpTlsProbeBytes;
  const stale = now - Date.parse(generatedAt) > 600_000 || now - polls.at(-1).time > 600_000;
  const firstSlot = Math.min(slot(polls[0].time), ...quarantine.keys());
  if ([...quarantine.keys()].some(id => id >= last)) throw new Error();
  return { diagnosticOnly: true, generatedAt, stale, first: polls[0].time, last: polls.at(-1).time,
    polls: polls.length, quarantined: quarantine.size, missing: last - firstSlot + 1 - polls.length, totals,
    observed: sensitivity(totals, 0).observed, reasons, signals, transport: transport.polls ? transport : null,
    evidence: covered ? { polls: covered, ...evidence } : null,
    serviceHints: serviceReport(polls, showNames), serviceHour: serviceHourReport(polls),
    // These disjoint probe pools are possibilities, never extra named bytes.
    probeScenarios: [25, 50, 100].map(share => ({ share, domainPct:
      metrics(totals.flowBytes, totals.namedBytes + Math.floor(probePool * share / 100), totals.appBytes).domainPct })),
    top };
}
