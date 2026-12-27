#!/usr/bin/env node
import { isIP } from "node:net";
import { readFileSync, lstatSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { classifyAppFamily, isClientAppMatch, unmatchedCatalogBucket } from "../lib/app-family.mjs";
import { matchesObservedFlowSample } from "../lib/traffic-coverage.mjs";
import { hasConnectionHost, qualifiedName, streamProof } from "../lib/traffic-name-evidence.mjs";
import { comparePublication } from "../lib/release-quality/comparison.mjs";
import { emptyBytes } from "../lib/release-quality/criteria.mjs";
import { toMskKey } from "../lib/accounting/time/window.mjs";

const slotSeconds = 300;
const iso = seconds => new Date(seconds * 1000).toISOString();
const service = value => ["service_system", "service_background"].includes(value);
const validName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

function verifiedName(fact, sample, links) {
  const name = fact.dns_qname || fact.connection_host;
  if (typeof name !== "string" || name.length > 253 || !validName.test(name) ||
      fact.destination !== name || (fact.sni && fact.sni !== name)) return;
  if (!fact.dns_qname) {
    if (!fact.dns_link_id && hasConnectionHost(fact) && streamProof(sample, "flow_host", name)) return name;
    return;
  }
  if (!fact.dns_link_id || fact.connection_host) return;
  const retained = links.all(fact.client_ip, fact.destination_ip, fact.dns_link_id);
  if (retained.length !== 1) return;
  const link = JSON.parse(retained[0].evidence_json);
  if (link.id !== fact.dns_link_id) return;
  const query = JSON.parse(link.evidence_json).dns_query;
  const answers = query?.id && query.source !== "connection_registry" ? new Map([[query.id, query]]) : new Map();
  if (qualifiedName(fact, sample, link, answers)) return name;
}

function readFact(row, links, time) {
  const fact = JSON.parse(row.evidence_json);
  const sample = JSON.parse(fact.evidence_json).sample;
  const sampleMs = Date.parse(row.event_ts_utc);
  if (!fact.fact_id || fact.fact_id !== row.fact_id || !fact.sample_id ||
      typeof fact.sample_id !== "string" || fact.sample_id.length > 256 ||
      fact.sample_id !== sample.sample_id || fact.event_ts_utc !== row.event_ts_utc ||
      !Number.isSafeInteger(sample.connections) || sample.connections < 1 ||
      !["tcp", "udp"].includes(sample.proto) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(row.event_ts_utc) ||
      !(sampleMs >= time * 1000 && sampleMs < (time + slotSeconds) * 1000) ||
      fact.bytes !== row.bytes || fact.evidence_level !== "flow_sample" ||
      !isIP(fact.client_ip) || !isIP(fact.destination_ip) || !matchesObservedFlowSample(fact, sample)) throw new Error();
  let name;
  try {
    name = verifiedName(fact, sample, links);
  } catch {
    // Invalid nested DNS evidence cannot supply a name.
  }
  const birth = Date.parse(sample.connection_start_utc);
  const key = sample.connections === 1 && /^[a-f0-9]{16}$/.test(sample.stream_key) &&
      /Z$/.test(sample.connection_start_utc) && birth <= sampleMs &&
      ["conntrack_event_delta", "conntrack_connection_delta"].includes(sample.source)
    ? [sample.stream_key, birth, fact.client_ip, fact.destination_ip, sample.remote_port, sample.proto].join("|")
    : null;
  return { id: fact.sample_id, sampleMs, bytes: fact.bytes, upload: fact.bytes_up,
    name: name?.toLowerCase(), proto: sample.proto, key,
    trafficClass: fact.traffic_class, ambiguous: fact.dns_status === "shared" ||
      Boolean(fact.dns_qname || fact.connection_host || fact.dns_link_id || fact.destination_kind === "domain") };
}

export function catalogGaps(db, end, { days = 3, history } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > 7 || !Number.isSafeInteger(end) || end < days * 86400) throw new Error();
  const start = end - days * 86400;
  const facts = db.prepare(`select fact_id,event_ts_utc,bytes,
    case when length(evidence_json) <= 65536 then evidence_json end as evidence_json
    from traffic_facts where evidence_level='flow_sample'
    and coalesce(nullif(event_ts_utc,''),collected_at) >= ?
    and coalesce(nullif(event_ts_utc,''),collected_at) < ? limit 2401`);
  const links = db.prepare(`select case when length(evidence_json) <= 65536 then evidence_json end as evidence_json
    from traffic_dns_links where client_ip=? and destination_ip=? and id=? limit 2`);
  const samples = new Map();
  const result = { start: iso(start), end: iso(end), excludedRows: 0, allBytes: 0, identifiedBytes: 0,
    matchedBytes: 0, gapBytes: 0, backgroundBytes: 0, providerBytes: 0, ambiguousBytes: 0 };
  for (let time = start; time < end; time += slotSeconds) {
    let count = 0;
    for (const row of facts.iterate(iso(time).slice(0, 19), iso(time + slotSeconds).slice(0, 19))) {
      if (++count > 2400 || samples.size >= 300000) throw new Error();
      let entry;
      try {
        entry = readFact(row, links, time);
      } catch {
        result.excludedRows++;
        continue;
      }
      if (samples.has(entry.id)) {
        result.excludedRows += samples.get(entry.id) ? 2 : 1;
        samples.set(entry.id, null);
      } else {
        samples.set(entry.id, entry);
      }
    }
  }
  const gaps = new Map();
  const transfers = new Map();
  let largest;
  result.withoutStreamIdentityBytes = 0;
  result.transport = { tcp: { bytes: 0, named: 0, apps: 0 }, udp: { bytes: 0, named: 0, apps: 0 } };
  // Count slots only after duplicate removal. Presence alone cannot prove a complete poll.
  const slots = new Set();
  const polls = new Map();
  let first = Infinity, last = -Infinity;
  for (const entry of samples.values()) {
    if (!entry) continue;
    const slot = Math.floor((entry.sampleMs - start * 1000) / (slotSeconds * 1000));
    slots.add(slot);
    first = Math.min(first, entry.sampleMs);
    last = Math.max(last, entry.sampleMs);
    const { name, bytes: amount } = entry;
    let poll;
    if (history !== undefined) {
      poll = polls.get(entry.sampleMs);
      if (!poll) {
        poll = { ...emptyBytes(), facts: 0 };
        polls.set(entry.sampleMs, poll);
      }
      poll.facts++;
      poll.flowBytes += amount;
      poll.uploadBytes += entry.upload;
      poll.downloadBytes += amount - entry.upload;
      poll[entry.proto + "Bytes"] += amount;
    }
    result.allBytes += amount;
    if (!Number.isSafeInteger(result.allBytes)) throw new Error();
    const transport = result.transport[entry.proto];
    transport.bytes += amount;
    // Sum verified deltas across polls before ranking. A single large row
    // need not be the largest transfer. Never export the underlying identity.
    let transfer;
    if (entry.key) {
      transfer = transfers.get(entry.key);
      if (!transfer) {
        transfer = { bytes: 0, named: 0, apps: 0, gap: 0 };
        transfers.set(entry.key, transfer);
      }
      transfer.bytes += amount;
      if (!largest || transfer.bytes > largest.bytes) largest = transfer;
    } else result.withoutStreamIdentityBytes += amount;
    if (!name) {
      if (entry.ambiguous) result.ambiguousBytes += amount;
      continue;
    }
    result.identifiedBytes += amount;
    transport.named += amount;
    if (transfer) transfer.named += amount;
    const app = classifyAppFamily(name);
    const bucket = !service(entry.trafficClass) && isClientAppMatch(name, app)
      ? "matchedBytes" : unmatchedCatalogBucket(name, app, entry.trafficClass);
    if (poll) {
      poll.namedBytes += amount;
      poll[bucket === "matchedBytes" ? "appBytes" : bucket] += amount;
    }
    result[bucket] += amount;
    if (bucket === "matchedBytes") {
      transport.apps += amount;
      if (transfer) transfer.apps += amount;
    }
    if (bucket === "gapBytes") {
      if (transfer) transfer.gap += amount;
      let group = gaps.get(name);
      if (!group) {
        group = { bytes: 0, tcpBytes: 0, udpBytes: 0, observedSlots: 0, lastSlot: -1, dates: new Set() };
        gaps.set(name, group);
      }
      group.bytes += amount;
      // One unordered batch can straddle Moscow midnight.
      group.dates.add(toMskKey(new Date(entry.sampleMs).toISOString()));
      group[entry.proto + "Bytes"] += amount;
      if (slot !== group.lastSlot) group.observedSlots++;
      group.lastSlot = slot;
    }
  }
  const expectedSlots = (end - start) / slotSeconds;
  const missingSlots = expectedSlots - slots.size;
  result.slotCoverage = {
    status: missingSlots || result.excludedRows ? "partial" : "all_slots_observed",
    slotSeconds, expectedSlots, observedSlots: slots.size, missingSlots,
    firstSampleAt: slots.size ? new Date(first).toISOString() : null,
    lastSampleAt: slots.size ? new Date(last).toISOString() : null,
  };
  const pct = (amount, total) => total ? Math.round(amount / total * 1000000) / 10000 : null;
  const impact = (removed = { bytes: 0, named: 0, apps: 0, gap: 0 }) => {
    const all = result.allBytes - removed.bytes, named = result.identifiedBytes - removed.named;
    const matched = result.matchedBytes - removed.apps, gap = result.gapBytes - removed.gap;
    return { all, named, matched, gap, appPct: pct(matched, named), appOfTotalPct: pct(matched, all),
      maxGainPoints: pct(gap, named) };
  };
  result.impact = { observed: impact(), withoutLargestIdentifiable: largest ? impact(largest) : null };
  result.gapDomains = gaps.size;
  result.top = [...gaps].sort((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0])).slice(0, 100)
    .map(([name, { bytes, tcpBytes, udpBytes, observedSlots, dates }]) => ({ name, bytes, tcpBytes, udpBytes,
      observedSlots, observedDays: dates.size, identifiedPct: pct(bytes, result.identifiedBytes), allPct: pct(bytes, result.allBytes) }));
  if (history !== undefined) result.publication = comparePublication(history, polls, start * 1000, end * 1000);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      private: { type: "boolean" }, days: { type: "string", default: "3" }, history: { type: "string" },
    } });
    const [path, end = Math.floor(Date.now() / 1000)] = positionals;
    if (!path || !values.private || positionals.length > 2 || !/^[1-7]$/.test(values.days)) throw new Error();
    let history;
    if (values.history !== undefined) {
      const stat = lstatSync(values.history);
      if (!stat.isFile() || stat.size > 8388608) throw new Error();
      history = JSON.parse(readFileSync(values.history, "utf8"));
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("pragma query_only=ON; pragma busy_timeout=1000; pragma cache_size=-4096; pragma mmap_size=0");
      process.stdout.write(JSON.stringify(catalogGaps(db, Number(end), { days: Number(values.days), history })) + "\n");
    } finally {
      db.close();
    }
  } catch {
    console.error("Catalog report unavailable. Usage: catalog-gaps.mjs DB --private [END_EPOCH_SECONDS] [--days 1..7] [--history FILE]");
    process.exitCode = 1;
  }
}
