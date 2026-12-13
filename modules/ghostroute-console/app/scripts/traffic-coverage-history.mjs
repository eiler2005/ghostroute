#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { trafficCoverage } from "../../../traffic-intelligence/lib/traffic-coverage.mjs";
import { mskWindowBounds, toMskKey, TZ } from "../src/lib/time/window.mjs";
import { trafficRetentionPolicy } from "./lib/traffic-retention.mjs";

const DAY = 86_400_000;
const POLL = 300_000;

function retentionHours() {
  const { compact, rawDays } = trafficRetentionPolicy();
  const hours = value => Math.max(1, Number(value || 24) || 1);
  return Math.min(rawDays * 24, compact ? 24 : Infinity,
    hours(process.env.GHOSTROUTE_SERVICE_RAW_RETENTION_HOURS),
    hours(process.env.GHOSTROUTE_UNCLASSIFIED_RAW_RETENTION_HOURS));
}

function counters() {
  return {
    samples: 0, excludedRows: 0, flowBytes: 0, dnsBytes: 0, connectionStartBytes: 0,
    connectionHostBytes: 0, identifiedBytes: 0, namedAppBytes: 0,
    identifiedAppBytes: 0, consensusBytes: 0, appBytes: 0,
  };
}

function add(target, values) {
  for (const [key, count] of Object.entries(values)) {
    target[key] += count;
    if (!Number.isSafeInteger(target[key])) throw new Error("Unsafe coverage total");
  }
}

// Console stores the reconciled v3 fact, with the original sample nested inside.
// The primary key prevents a replayed fact from appearing in two batches.
function sampleFact(row, time) {
  try {
    const fact = JSON.parse(row.evidence_json);
    const proof = JSON.parse(fact.evidence_json);
    const sample = proof.sample;
    if (fact.evidence_level !== "flow_sample" || fact.fact_id !== row.fact_id || !fact.fact_id ||
        !fact.sample_id || sample?.sample_id !== fact.sample_id || sample.status !== "ok" ||
        !["conntrack_connection_delta", "conntrack_event_delta"].includes(sample.source) ||
        fact.sources?.[0] !== "traffic-evidence" || fact.sources[1] !== sample.source ||
        fact.allocation_basis !== "observed_delta" || fact.byte_confidence !== "observed" ||
        Date.parse(fact.event_ts_utc) !== time || Date.parse(sample.ts) !== time ||
        !Number.isSafeInteger(row.bytes) || row.bytes < 0 ||
        fact.bytes !== row.bytes || sample.total_bytes !== row.bytes) return null;
    return { ...fact, evidence_json: proof };
  } catch {
    return null;
  }
}

function collect(db, start, now, days) {
  const rows = db.prepare(`
    select fact_id, event_ts_utc, bytes, evidence_json from traffic_facts
    where evidence_level = 'flow_sample' and event_ts_utc >= ? and event_ts_utc <= ?
  `).iterate(new Date(start).toISOString(), new Date(now).toISOString());
  // Neither SQL ordering nor a complete week of raw facts in memory is needed.
  const batch = [];
  let batchDay;
  function flush() {
    if (!batch.length) return;
    const { flowBytes, dns, destinations, applications } = trafficCoverage({ schema_version: 3, traffic_facts: batch });
    add(batchDay.totals, {
      samples: batch.length, flowBytes, dnsBytes: dns.namedBytes, connectionStartBytes: dns.connectionStartBytes,
      connectionHostBytes: destinations.connectionHostBytes, identifiedBytes: destinations.identifiedBytes,
      namedAppBytes: applications.catalogBytes, identifiedAppBytes: applications.identifiedCatalogBytes,
      consensusBytes: applications.consensusBytes, appBytes: applications.attributedBytes,
    });
    batch.length = 0;
  }
  for (const row of rows) {
    const time = Date.parse(row.event_ts_utc);
    const day = days[Math.floor((time - start) / DAY)];
    if (!day || time > now) throw new Error("Invalid event time");
    const fact = sampleFact(row, time);
    if (!fact) {
      day.totals.excludedRows++;
      continue;
    }
    if (batch.length >= 512 || batch[0]?.event_ts_utc !== fact.event_ts_utc) flush();
    batchDay = day;
    batch.push(fact);
    day.slots.add(Math.floor((time - day.start) / POLL));
  }
  flush();
}

const pct = (part, total) => total ? Math.round(part * 1000 / total) / 10 : null;

function summarize(days, now, cutoff) {
  const totals = counters();
  let observedSlots = 0, missingSlots = 0;
  for (const day of days) {
    add(totals, day.totals);
    const elapsed = Math.floor(Math.min(now - day.start, DAY) / POLL);
    observedSlots += day.slots.size;
    for (let slot = 0; slot < elapsed; slot++) {
      if (!day.slots.has(slot)) missingSlots++;
    }
  }
  const start = days[0].start;
  const current = days.at(-1).start + DAY > now;
  const retentionRisk = start < cutoff;
  const partial = current || retentionRisk || missingSlots > 0 || totals.excludedRows > 0;
  const status = !totals.samples ? "no_samples" : !totals.flowBytes ? "zero" : partial ? "partial" : "observed";
  return {
    start: toMskKey(start), status, partial, current, retentionRisk, observedSlots, missingSlots, ...totals,
    dnsPct: pct(totals.dnsBytes, totals.flowBytes),
    identifiedPct: pct(totals.identifiedBytes, totals.flowBytes),
    appsOfNamedPct: pct(totals.namedAppBytes, totals.dnsBytes),
    appsOfIdentifiedPct: pct(totals.identifiedAppBytes, totals.identifiedBytes),
    appsOfAllPct: pct(totals.appBytes, totals.flowBytes),
  };
}

export function trafficCoverageHistory(filename, now = Date.now()) {
  const start = Date.parse(mskWindowBounds("week", new Date(now)).startUtc) - 7 * DAY;
  const days = Array.from({ length: Math.floor((now - start) / DAY) + 1 }, (_, index) =>
    ({ start: start + index * DAY, totals: counters(), slots: new Set() }));
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    collect(db, start, now, days);
  } finally {
    db.close();
  }
  const shortestRawHours = retentionHours();
  const cutoff = now - shortestRawHours * 3_600_000;
  return {
    diagnosticOnly: true, asOfUtc: new Date(now).toISOString(), timeZone: TZ, shortestRawHours,
    daily: days.map(day => summarize([day], now, cutoff)),
    weekly: [days.slice(0, 7), days.slice(7)].map(week => summarize(week, now, cutoff)),
  };
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const data = process.env.GHOSTROUTE_CONSOLE_DATA_DIR || path.resolve(import.meta.dirname, "../../data");
  try {
    console.log(JSON.stringify(trafficCoverageHistory(path.join(data, "ghostroute.db")), null, 2));
  } catch {
    console.error("Could not read the Console traffic history. Check the data directory and schema.");
    process.exitCode = 1;
  }
}
