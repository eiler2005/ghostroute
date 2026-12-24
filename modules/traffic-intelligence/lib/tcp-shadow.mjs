import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { consensusFamily } from "./app-family.mjs";
import { matchesObservedFlowSample } from "./traffic-coverage.mjs";
import { qualifiedConsensus, qualifiedName, streamProof } from "./traffic-name-evidence.mjs";

const SLOT = 300;
const MAX_SLOTS = 24;
const MAX_RECORDS = 512;
const MAX_FACTS = 2400;
export const MAX_INPUT_BYTES = 6 * 1024 * 1024;
const KEY = /^[a-f0-9]{16}$/;
const PROOF = /^[a-f0-9]{64}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i;
const statusNames = ["complete", "skipped", "stopped"];
const sourceNames = ["tls", "clash", "both"];
const reasonNames = new Set(["ok", "start_memory", "memory", "rss_limit", "load", "iowait", "pressure",
  "no_leases", "packet_limit", "event_limit", "kernel_drops", "timeout", "storage", "disabled",
  "clock", "stale", "unavailable", "missed", "unsupported"]);
const handoffFields = ["handoff_facts", "input_capped", "dropped_groups"];
const factTime = "coalesce(nullif(event_ts_utc,''),collected_at)";
const iso = sec => new Date(sec * 1000).toISOString();
const count = n => Number.isSafeInteger(n) && n >= 0;
const hostname = name => typeof name === "string" && name.length <= 253 &&
  name.match(HOST)?.[0] === name && !isIP(name) ? name.toLowerCase().replace(/\.$/, "") : "";

function requireValid(value) {
  if (!value) throw new Error("Invalid TCP shadow input");
}

export function parseTcpShadow(text) {
  requireValid(typeof text === "string" && Buffer.byteLength(text) <= MAX_INPUT_BYTES);
  const lines = text.trimEnd().split(/\r?\n/);
  requireValid(lines.length <= MAX_SLOTS);
  const slots = new Map();
  for (const line of lines) {
    let slot;
    try { slot = JSON.parse(line); } catch { requireValid(false); }
    requireValid(slot && slot.version === 1 && count(slot.epoch) && slot.epoch > 0 &&
      slot.epoch + SLOT * MAX_SLOTS < 8.64e12 && slot.epoch % SLOT === 60 &&
      statusNames.includes(slot.status) && typeof slot.reason === "string" &&
      slot.reason.match(/^[a-z][a-z_]{0,63}$/)?.[0] === slot.reason && count(slot.starts) &&
      Array.isArray(slot.records) && slot.records.length <= Math.min(MAX_RECORDS, slot.starts) &&
      (slot.status === "complete" ? slot.reason === "ok" : slot.records.length === 0) &&
      Object.entries(slot).every(([key, value]) =>
        ["version", "epoch", "status", "reason", "starts", "records", ...handoffFields].includes(key) ||
        Number.isFinite(value)));
    requireValid(!slots.size || slot.epoch > [...slots.keys()].at(-1) &&
      slot.epoch - slots.keys().next().value < MAX_SLOTS * SLOT);
    for (const record of slot.records) {
      requireValid(record && typeof record.key === "string" && record.key.length === 16 && KEY.test(record.key) &&
        typeof record.proof === "string" && record.proof.length === 64 && PROOF.test(record.proof) &&
        count(record.born) && record.born >= slot.epoch && record.born < slot.epoch + SLOT &&
        count(record.at) && Math.abs(record.at - record.born) <= 3 &&
        hostname(record.host) && sourceNames.includes(record.source) &&
        (record.ech === undefined || typeof record.ech === "boolean") &&
        (record.conflict === undefined || typeof record.conflict === "boolean"));
    }
    slots.set(slot.epoch, slot);
  }
  return slots;
}

function dnsLink(fact, row, queries) {
  const params = [fact.client_ip, fact.destination_ip, fact.dns_link_id];
  const current = queries.currentLinks.all(...params, row.snapshot_id);
  const retained = current.length ? current : queries.previousLinks.all(...params);
  if (!retained.length || retained.some(item => item.evidence_json !== retained[0].evidence_json)) return null;
  const stored = retained[0], link = JSON.parse(stored.evidence_json);
  if (link.id !== stored.id || link.client_ip !== stored.client_ip || link.destination_ip !== stored.destination_ip ||
      typeof link.evidence_json !== "string") return null;
  return link;
}

const routeRules = new Map([
  ["ipset|managed_domain|STEALTH_DOMAINS", "managed"],
  ["ipset|static_network|VPN_STATIC_NETS", "static"],
  ["ipset|selected_full_vps|GR_A_FULL_VPS", "full-vps"],
  ["ipset|default_direct|", "direct"],
  ["policy|udp_direct|", "direct"],
]);
const policy = row => [row.route_source, row.route_basis, row.matched_ipset].join("|");
function summarize(row, queries) {
  const fact = JSON.parse(row.evidence_json);
  const sample = JSON.parse(fact.evidence_json).sample;
  requireValid(fact.fact_id && fact.fact_id === row.fact_id && typeof fact.fact_id === "string" &&
    typeof fact.sample_id === "string" && fact.sample_id && fact.sample_id === sample.sample_id &&
    fact.event_ts_utc === row.event_ts_utc && fact.bytes === row.bytes &&
    fact.evidence_level === "flow_sample" && matchesObservedFlowSample(fact, sample));
  const ips = isIP(sample.client_ip) && isIP(sample.remote_ip);
  const ambiguous = fact.dns_status === "shared" || sample.name_source === "shared" || sample.name_source === "invalid" ||
    (fact.dns_candidate_domains !== undefined &&
      (!Array.isArray(fact.dns_candidate_domains) || fact.dns_candidate_domains.length > 0));
  const consistent = name => !ambiguous &&
    [fact.sni, fact.connection_host, sample.sni, sample.connection_host, sample.connection_name]
      .every(hint => !hint || hostname(hint) === name);
  let dns = "", host = "", dnsAge, dnsProofType, sharedCandidates;
  if (ips && fact.dns_link_id) {
    try {
      const link = dnsLink(fact, row, queries);
      const evidence = link && JSON.parse(link.evidence_json);
      const query = evidence?.dns_query, candidates = evidence?.candidate_domains;
      const name = hostname(fact.dns_qname);
      // Older links omit the list. A single-name link must never conceal a competing answer.
      if (link && name && fact.destination === fact.dns_qname && consistent(name) &&
          (candidates === undefined || (Array.isArray(candidates) && candidates.length === 1 &&
            hostname(candidates[0]) === name))) {
        const answers = query?.id && query.source !== "connection_registry" ? new Map([[query.id, query]]) : new Map();
        if (qualifiedName(fact, sample, link, answers)) {
          dns = name;
          dnsAge = (Date.parse(sample.connection_start_utc) - Date.parse(query.ts)) / 1000;
          dnsProofType = query.source === "connection_registry" ? "pinnedRegistry" :
            link.link_type === "exact_client_ip" ? "exactClientIp" : "connectionStart";
        }
      } else if (link && sample.proto === "tcp" && fact.dns_status === "shared" && sample.name_source === "shared" &&
          !fact.connection_host && !fact.sni && !sample.connection_name && !sample.connection_host && !sample.sni &&
          Object.hasOwn(sample, "candidate_descriptor") && query?.id && query.qtype === "A" && query.status === "ok" &&
          query.event_type === "answer" && ["source_seconds", "source_timestamp"].includes(query.ts_source) &&
          Array.isArray(fact.dns_candidate_domains) &&
          fact.dns_candidate_domains.every(domain => Boolean(domain) && hostname(domain) === domain) &&
          qualifiedConsensus(fact, sample, link, new Map())) {
        // The helper verifies the retained birth descriptor against the fact, link and exact stream tuple.
        sharedCandidates = fact.dns_candidate_domains;
      }
    } catch {
      // Retention or malformed name evidence leaves this sample unnamed.
    }
  }
  if (ips && fact.dns_status === "no_match" && !fact.dns_link_id && !fact.dns_qname &&
      fact.destination_kind === "domain" && hostname(fact.destination) === hostname(fact.connection_host) &&
      consistent(hostname(fact.connection_host)) &&
      streamProof(sample, "flow_host", fact.connection_host)) host = hostname(fact.connection_host);
  const end = Date.parse(sample.ts) / 1000;
  const born = Date.parse(sample.connection_start_utc) / 1000;
  const hasStart = sample.connections === 1 && Number.isFinite(born) && born > 0 && born <= end;
  const port = String(sample.remote_port);
  const key = typeof sample.stream_key === "string" && sample.stream_key.length === 16 && KEY.test(sample.stream_key)
    ? sample.stream_key : "";
  const proof = key && hasStart && count(born) && ips && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535
    ? createHash("sha256").update([sample.client_ip, sample.remote_ip, port, sample.proto, key, born].join("|")).digest("hex")
    : "";
  const unnamed = fact.dns_status === "no_match" && fact.destination_kind === "ip" &&
    fact.destination === fact.destination_ip && !fact.dns_qname && !fact.dns_link_id && !fact.connection_host &&
    !fact.sni && !sample.connection_name && !sample.connection_host && !sample.sni && !sample.name_source;
  const verified = fact.route_status === "verified" && fact.route_verification === "verified_vps" &&
    fact.via_vps_bytes === fact.bytes ? "vps" :
    fact.route_status === "verified" && fact.route_verification === "verified_direct" &&
    fact.direct_bytes === fact.bytes ? "direct" : "unverified";
  return {
    factId: fact.fact_id, sampleId: fact.sample_id, key, proof, born, hasStart, end, dns, host, dnsAge, dnsProofType,
    sharedCandidates,
    sharedDigest: sharedCandidates && sample.candidate_digest,
    shared: fact.dns_status === "shared",
    blocked: ambiguous || (!dns && !host && !unnamed),
    bytes: fact.bytes, up: fact.bytes_up, down: fact.bytes_down,
    transport: ["tcp", "udp"].includes(sample.proto) ? sample.proto : "other",
    trafficRoute: policy(fact) === policy(sample) ? routeRules.get(policy(sample)) ?? "unknown" : "unknown",
    verified,
  };
}

function readPoll(slot, queries, now) {
  // The reader start labels the delta that is published by the following poll.
  const end = slot.epoch + SLOT;
  if (now < end + 30) return { gap: "baseline_pending" };
  const entries = [];
  let stamp;
  for (const row of queries.facts.iterate(iso(end - 30), iso(end + 30))) {
    if (entries.length >= MAX_FACTS) return { gap: "baseline_capped" };
    try {
      const sample = summarize(row, queries);
      requireValid(Number.isFinite(sample.end) && (stamp === undefined || stamp === sample.end));
      stamp = sample.end;
      entries.push(sample);
    } catch {
      return { gap: "baseline_invalid" };
    }
  }
  if (entries.length >= MAX_FACTS) return { gap: "baseline_capped" };
  const handoffVerified = handoffFields.some(field => Object.hasOwn(slot, field));
  if (handoffVerified && (slot.handoff_facts !== entries.length || slot.input_capped !== 0 ||
      slot.dropped_groups !== 0)) return { gap: "baseline_handoff" };
  if (entries.length === 1200 && !handoffVerified) return { gap: "baseline_capped" };
  return entries.length ? { entries, stamp, handoffVerified } : { gap: "baseline_missing" };
}

function totals() {
  return { samples: 0, bytes: 0, upBytes: 0, downBytes: 0, baselineNamedBytes: 0, baselineDnsBytes: 0,
    baselineHostBytes: 0, sharedDnsBytes: 0, rejectedNameBytes: 0, unnamedWithoutStartBytes: 0, unnamedAtStartBytes: 0,
    addedNamedBytes: 0, newTcpBytes: 0, newTcpSamples: 0, newTcpNamedBytes: 0,
    tcpWithoutStartBytes: 0, tcpUnlinkedStartBytes: 0, dnsAgreementBytes: 0, dnsConflictBytes: 0,
    clashOnlyBytes: 0, blockedBytes: 0, sharedDnsConfirmedBytes: 0, conflictingNamedBytes: 0 };
}

function comparesDns(sample, record) {
  return sample.dns && record && record.source !== "clash" && !record.ech && !record.conflict;
}

function dnsComparisonTotals() {
  const counts = () => ({ comparableSamples: 0, comparableBytes: 0, conflictingSamples: 0, conflictingBytes: 0 });
  const breakout = keys => Object.fromEntries(keys.map(key => [key, counts()]));
  return {
    all: counts(),
    byAgeAtBirth: breakout(["upTo10s", "over10To60s", "over60To600s"]),
    byProofType: breakout(["pinnedRegistry", "exactClientIp", "connectionStart"]),
    byNameRelation: breakout(["exact", "sameClientApp", "ancestorOrDescendant", "other"]),
  };
}

function measureDnsComparison(comparison, sample, record) {
  if (!comparesDns(sample, record)) return;
  const { dns, dnsAge, dnsProofType, bytes } = sample;
  const host = record.host;
  const conflict = dns !== host;
  const age = dnsAge <= 10 ? "upTo10s" : dnsAge <= 60 ? "over10To60s" : "over60To600s";
  const relation = !conflict ? "exact" : consensusFamily([dns, host]) ? "sameClientApp" :
    dns.endsWith(`.${host}`) || host.endsWith(`.${dns}`) ? "ancestorOrDescendant" : "other";
  for (const counts of [comparison.all, comparison.byAgeAtBirth[age], comparison.byProofType[dnsProofType],
    comparison.byNameRelation[relation]]) {
    counts.comparableSamples++;
    counts.comparableBytes += bytes;
    if (conflict) {
      counts.conflictingSamples++;
      counts.conflictingBytes += bytes;
    }
  }
}

function measure(total, sample, record, state) {
  total.samples++;
  total.bytes += sample.bytes;
  total.upBytes += sample.up;
  total.downBytes += sample.down;
  if (sample.dns || sample.host) total.baselineNamedBytes += sample.bytes;
  else if (sample.shared) total.sharedDnsBytes += sample.bytes;
  else if (sample.blocked) total.rejectedNameBytes += sample.bytes;
  else if (!sample.hasStart) total.unnamedWithoutStartBytes += sample.bytes;
  else total.unnamedAtStartBytes += sample.bytes;
  if (sample.dns) total.baselineDnsBytes += sample.bytes;
  if (sample.host) total.baselineHostBytes += sample.bytes;
  if (state.added) total.addedNamedBytes += sample.bytes;
  if (sample.transport !== "tcp") return;
  if (state.newTcp) {
    total.newTcpSamples++;
    total.newTcpBytes += sample.bytes;
    if (sample.dns || sample.host || state.added) total.newTcpNamedBytes += sample.bytes;
    if (!record) total.tcpUnlinkedStartBytes += sample.bytes;
  }
  if (!sample.hasStart) total.tcpWithoutStartBytes += sample.bytes;
  if (!record) return;
  if (record.source === "clash") total.clashOnlyBytes += sample.bytes;
  const baselineName = sample.dns || sample.host;
  if (baselineName && !sample.blocked && record.source !== "clash" && !record.ech && !record.conflict &&
      record.host !== baselineName) total.conflictingNamedBytes += sample.bytes;
  if (comparesDns(sample, record)) {
    total[record.host === sample.dns ? "dnsAgreementBytes" : "dnsConflictBytes"] += sample.bytes;
  }
  if (state.sharedConfirmed) total.sharedDnsConfirmedBytes += sample.bytes;
  if (state.blocked) total.blockedBytes += sample.bytes;
}

function result(total) {
  requireValid(Object.values(total).every(count));
  requireValid(total.baselineNamedBytes + total.sharedDnsBytes + total.rejectedNameBytes +
    total.unnamedWithoutStartBytes + total.unnamedAtStartBytes === total.bytes);
  const pct = (bytes, denominator = total.bytes) =>
    denominator ? Math.round(bytes / denominator * 10000) / 100 : null;
  const candidateNamedBytes = total.baselineNamedBytes + total.addedNamedBytes;
  const conservativeNamedBytes = candidateNamedBytes - total.conflictingNamedBytes;
  const dnsComparedBytes = total.dnsAgreementBytes + total.dnsConflictBytes;
  return { ...total, candidateNamedBytes, baselineNamedPct: pct(total.baselineNamedBytes),
    candidateNamedPct: pct(candidateNamedBytes), addedNamedPct: pct(total.addedNamedBytes),
    conservativeNamedBytes, conservativeNamedPct: pct(conservativeNamedBytes),
    dnsComparedBytes, dnsAgreementPct: pct(total.dnsAgreementBytes, dnsComparedBytes) };
}

const buckets = keys => new Map(keys.map(key => [key, totals()]));
const reportBuckets = group => Object.fromEntries([...group].map(([key, total]) => [key, result(total)]));

export function compareTcpShadow(db, text, now = Math.floor(Date.now() / 1000)) {
  const slots = parseTcpShadow(text);
  const links = `select id,client_ip,destination_ip,
    case when length(evidence_json) <= 65536 then evidence_json end as evidence_json
    from traffic_dns_links where client_ip=? and destination_ip=? and id=?`;
  const queries = {
    facts: db.prepare(`select fact_id,event_ts_utc,bytes,snapshot_id,
      case when length(evidence_json) <= 65536 then evidence_json end as evidence_json from traffic_facts
      where ${factTime} between ? and ? and evidence_level='flow_sample' limit ${MAX_FACTS + 1}`),
    currentLinks: db.prepare(`${links} and snapshot_id=? limit 2`),
    previousLinks: db.prepare(`${links} order by collected_at desc limit 2`),
  };
  const start = slots.keys().next().value, end = [...slots.keys()].at(-1);
  const polls = new Map();
  const records = new Map(), reused = new Set(), proofs = new Map();
  const seenFacts = new Map(), seenSamples = new Map();
  const gaps = { reader_missing: 0, reader_skipped: 0, reader_stopped: 0,
    baseline_pending: 0, baseline_missing: 0, baseline_capped: 0, baseline_invalid: 0, baseline_irregular: 0,
    baseline_handoff: 0 };
  const readerReasons = {};
  // Validate the entire window before scoring so a later reuse cannot leave earlier credit.
  for (let epoch = start; epoch <= end; epoch += SLOT) {
    const slot = slots.get(epoch);
    const poll = !slot ? { gap: "reader_missing" } : slot.status !== "complete"
      ? { gap: `reader_${slot.status}` } : readPoll(slot, queries, now);
    const previous = polls.get(epoch - SLOT);
    if (previous?.stamp !== undefined && poll.stamp !== undefined &&
        Math.abs(poll.stamp - previous.stamp - SLOT) > 30) poll.gap = "baseline_irregular";
    polls.set(epoch, poll);
    if (slot?.status !== "complete") continue;
    for (const record of slot.records) {
      if (records.has(record.key)) reused.add(record.key);
      else records.set(record.key, { ...record, host: hostname(record.host), epoch });
    }
    const seenKeys = new Set();
    for (const entry of poll.entries ?? []) {
      for (const [seen, id] of [[seenFacts, entry.factId], [seenSamples, entry.sampleId]]) {
        if (seen.has(id)) {
          poll.gap = seen.get(id).gap = "baseline_invalid";
        } else seen.set(id, poll);
      }
      if (!entry.key) continue;
      if (seenKeys.has(entry.key) || proofs.has(entry.key) && proofs.get(entry.key) !== entry.proof) {
        reused.add(entry.key);
      }
      seenKeys.add(entry.key);
      proofs.set(entry.key, entry.proof);
    }
  }

  const observations = new Map(), blocked = new Set(), sharedVeto = new Set(), sharedDigests = new Map();
  const diagnostics = { records: 0, witnessedStarts: 0, matchedStarts: 0, reusedKeys: 0,
    incompatibleRecords: 0, excludedEch: 0, excludedConflicts: 0, clashOnly: 0, unmatchedRecords: 0 };
  for (const [epoch, poll] of polls) {
    if (poll.gap) continue;
    const slot = slots.get(epoch);
    diagnostics.records += slot.records.length;
    diagnostics.witnessedStarts += slot.starts;
    for (const entry of poll.entries) {
      const record = records.get(entry.key);
      if (!record || reused.has(entry.key) || entry.transport !== "tcp" || record.proof !== entry.proof ||
          record.born !== entry.born || record.at > entry.end) continue;
      const name = entry.dns || entry.host;
      // Contradictory evidence vetoes an identity even when a gap prevents extending it.
      if (entry.blocked || name && name !== record.host) {
        blocked.add(record.key);
        if (!entry.sharedCandidates?.includes(record.host)) sharedVeto.add(record.key);
      }
      if (entry.sharedDigest) {
        const digest = sharedDigests.get(record.key);
        if (digest && digest !== entry.sharedDigest) sharedVeto.add(record.key);
        sharedDigests.set(record.key, entry.sharedDigest);
      }
      const previous = observations.get(record.key);
      if (record.epoch !== epoch && previous !== epoch - SLOT) continue;
      observations.set(record.key, epoch);
      entry.record = record;
      if (record.epoch === epoch) diagnostics.matchedStarts++;
    }
  }
  for (const [key, record] of records) {
    if (polls.get(record.epoch).gap) continue;
    if (reused.has(key)) diagnostics.reusedKeys++;
    else if (record.ech) diagnostics.excludedEch++;
    else if (record.conflict) diagnostics.excludedConflicts++;
    else if (record.source === "clash") diagnostics.clashOnly++;
    else if (proofs.has(key) && proofs.get(key) !== record.proof) diagnostics.incompatibleRecords++;
    else if (!observations.has(key)) diagnostics.unmatchedRecords++;
  }
  requireValid(Object.values(diagnostics).every(count));

  const all = totals(), dnsComparison = dnsComparisonTotals();
  const byTrafficRoute = buckets(["managed", "static", "full-vps", "direct", "unknown"]);
  const byVerifiedRoute = buckets(["vps", "direct", "unverified"]);
  const byTransport = buckets(["tcp", "udp", "other"]);
  let completeSlots = 0, pairedSlots = 0, verifiedHandoffSlots = 0;
  const slotCounts = [];
  for (const [epoch, poll] of polls) {
    const slot = slots.get(epoch);
    const reason = slot && (reasonNames.has(slot.reason) ? slot.reason : "other");
    const slotSummary = { index: (epoch - start) / SLOT, status: poll.gap ?? "paired",
      witnessedStarts: slot?.starts ?? null, records: slot?.records.length ?? null };
    if (reason) {
      readerReasons[reason] = (readerReasons[reason] ?? 0) + 1;
      slotSummary.readerReason = reason;
    }
    if (slot?.status === "complete") completeSlots++;
    if (poll.gap) {
      gaps[poll.gap]++;
      slotCounts.push(slotSummary);
      continue;
    }
    pairedSlots++;
    if (poll.handoffVerified) verifiedHandoffSlots++;
    const slotTotal = totals();
    for (const entry of poll.entries) {
      const record = entry.record;
      const state = {
        newTcp: entry.hasStart && entry.born >= epoch && entry.born < epoch + SLOT,
        blocked: record && (record.ech || record.conflict || blocked.has(record.key)),
        sharedConfirmed: record && record.source !== "clash" && !record.ech && !record.conflict &&
          !sharedVeto.has(record.key) && entry.sharedCandidates?.includes(record.host),
      };
      state.added = record && !state.blocked && record.source !== "clash" && !entry.dns && !entry.host;
      measureDnsComparison(dnsComparison, entry, record);
      for (const total of [all, slotTotal, byTransport.get(entry.transport),
        byTrafficRoute.get(entry.trafficRoute), byVerifiedRoute.get(entry.verified)]) measure(total, entry, record, state);
    }
    slotCounts.push({ ...slotSummary, handoffVerified: poll.handoffVerified, ...result(slotTotal) });
  }
  return {
    version: 1, diagnosticOnly: true, slots: polls.size, completeSlots, pairedSlots, verifiedHandoffSlots,
    gaps, readerReasons,
    slotCounts, diagnostics, dnsComparison,
    all: result(all), byTrafficRoute: reportBuckets(byTrafficRoute), byVerifiedRoute: reportBuckets(byVerifiedRoute),
    byTransport: reportBuckets(byTransport),
  };
}
