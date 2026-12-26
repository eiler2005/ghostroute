#!/usr/bin/env node
import { isIP } from "node:net";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { classifyAppFamily, isClientAppMatch, unmatchedCatalogBucket } from "../lib/app-family.mjs";
import { matchesObservedFlowSample } from "../lib/traffic-coverage.mjs";
import { hasConnectionHost, qualifiedName, streamProof } from "../lib/traffic-name-evidence.mjs";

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
  return { id: fact.sample_id, sampleMs, bytes: fact.bytes, name: name?.toLowerCase(),
    trafficClass: fact.traffic_class, ambiguous: fact.dns_status === "shared" ||
      Boolean(fact.dns_qname || fact.connection_host || fact.dns_link_id || fact.destination_kind === "domain") };
}

export function catalogGaps(db, end) {
  if (!Number.isSafeInteger(end) || end < 259200) throw new Error();
  const start = end - 259200;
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
  // Count slots only after duplicate removal. Presence alone cannot prove a complete poll.
  const slots = new Set();
  let first = Infinity, last = -Infinity;
  for (const entry of samples.values()) {
    if (!entry) continue;
    slots.add(Math.floor((entry.sampleMs - start * 1000) / (slotSeconds * 1000)));
    first = Math.min(first, entry.sampleMs);
    last = Math.max(last, entry.sampleMs);
    const { name, bytes: amount } = entry;
    result.allBytes += amount;
    if (!Number.isSafeInteger(result.allBytes)) throw new Error();
    if (!name) {
      if (entry.ambiguous) result.ambiguousBytes += amount;
      continue;
    }
    result.identifiedBytes += amount;
    const app = classifyAppFamily(name);
    const bucket = !service(entry.trafficClass) && isClientAppMatch(name, app)
      ? "matchedBytes" : unmatchedCatalogBucket(name, app, entry.trafficClass);
    result[bucket] += amount;
    if (bucket === "gapBytes") {
      gaps.set(name, (gaps.get(name) || 0) + amount);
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
  const pct = (amount, total) => Math.round(amount / total * 1000000) / 10000;
  result.gapDomains = gaps.size;
  result.top = [...gaps].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 100)
    .map(([name, amount]) => ({ name, bytes: amount, identifiedPct: pct(amount, result.identifiedBytes),
      allPct: pct(amount, result.allBytes) }));
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , path, flag, end = Math.floor(Date.now() / 1000)] = process.argv;
  try {
    if (!path || flag !== "--private" || process.argv.length > 5) throw new Error();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("pragma query_only=ON; pragma busy_timeout=1000; pragma cache_size=-4096; pragma mmap_size=0");
      process.stdout.write(JSON.stringify(catalogGaps(db, Number(end))) + "\n");
    } finally {
      db.close();
    }
  } catch {
    console.error("Catalog report unavailable. Usage: catalog-gaps.mjs DB --private [END_EPOCH_SECONDS]");
    process.exitCode = 1;
  }
}
