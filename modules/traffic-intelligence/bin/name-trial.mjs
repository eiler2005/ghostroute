#!/usr/bin/env node
// Aggregate retained observations in place. Never export a connection or a name.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesObservedFlowSample, trafficCoverage } from "../lib/traffic-coverage.mjs";
import { streamProof } from "../lib/traffic-name-evidence.mjs";

const SLOT = 300;
const MODES = ["both", "baseline", "dns", "hosts"];
const pct = (n, d) => d ? Math.round(n * 10000 / d) / 100 : null;
const counts = () => ({ bytes: 0, dns: 0, host: 0, named: 0, apps: 0,
  tcp: 0, tcpNamed: 0, udp: 0, udpNamed: 0 });
const result = x => ({ ...x, dnsPct: pct(x.dns, x.bytes), namedPct: pct(x.named, x.bytes),
  appsOfNamedPct: pct(x.apps, x.named), hostSharePct: pct(x.host, x.bytes),
  tcpNamedPct: pct(x.tcpNamed, x.tcp), udpNamedPct: pct(x.udpNamed, x.udp) });

function check(value) {
  if (!value) throw new Error("Invalid trial input");
}

function add(target, row) {
  for (const k of Object.keys(target)) {
    check(Number.isSafeInteger(row?.[k]) && row[k] >= 0);
    target[k] += row[k];
    check(Number.isSafeInteger(target[k]));
  }
  check(row.dns + row.host === row.named && row.apps <= row.named && row.named <= row.bytes &&
    row.tcp + row.udp <= row.bytes && row.tcpNamed <= row.tcp && row.udpNamed <= row.udp &&
    row.tcpNamed + row.udpNamed <= row.named);
}

function measure(target, facts) {
  if (!facts.length) return;
  const { flowBytes, dns, destinations, applications, byTransport } =
    trafficCoverage({ schema_version: 3, traffic_facts: facts });
  add(target, { bytes: flowBytes, dns: dns.namedBytes, host: destinations.connectionHostBytes,
    named: destinations.identifiedBytes, apps: applications.identifiedCatalogBytes,
    tcp: byTransport.tcp.flowBytes, tcpNamed: byTransport.tcp.identifiedBytes,
    udp: byTransport.udp.flowBytes, udpNamed: byTransport.udp.identifiedBytes });
}

function isEpoch(t) {
  return Number.isSafeInteger(t) && t > 0 && t % SLOT === 60;
}

// A slot is named by the reader start. Its deltas are published at the NEXT poll.
// Read one poll at a time through the expiry index to keep WAL read locks short.
export function snapshot(db, start, slots) {
  check(isEpoch(start) && Number.isInteger(slots) && slots >= 1 && slots <= 240);
  const statement = db.prepare(`select fact_id,event_ts_utc,bytes,evidence_json from traffic_facts
    where coalesce(nullif(event_ts_utc,''),collected_at) between ? and ?
    and evidence_level='flow_sample'`);
  const iso = t => new Date(t * 1000).toISOString();
  const polls = [];
  for (let epoch = start; epoch < start + slots * SLOT; epoch += SLOT) {
    const end = epoch + SLOT;
    const all = counts(), opened = counts(), ids = new Set(), batch = [], cohort = [];
    let stamp, excluded = 0;
    function flush() {
      measure(all, batch);
      measure(opened, cohort);
      batch.length = cohort.length = 0;
    }
    for (const row of statement.iterate(iso(end - 30), iso(end + 30))) {
      try {
        const fact = JSON.parse(row.evidence_json);
        const sample = JSON.parse(fact.evidence_json).sample;
        check(fact.fact_id && fact.fact_id === row.fact_id && fact.sample_id &&
          fact.sample_id === sample.sample_id && !ids.has(sample.sample_id) &&
          fact.event_ts_utc === row.event_ts_utc && fact.bytes === row.bytes &&
          fact.evidence_level === "flow_sample" && matchesObservedFlowSample(fact, sample));
        check(!stamp || stamp === row.event_ts_utc);
        stamp = row.event_ts_utc;
        if (fact.connection_host) check(streamProof(sample, "flow_host", fact.connection_host));
        ids.add(sample.sample_id);
        batch.push(fact);
        const birth = Date.parse(sample.connection_start_utc);
        // Long-running connections can carry a name from a previous mode.
        if (sample.connections === 1 && birth >= epoch * 1000 && birth <= Date.parse(stamp)) cohort.push(fact);
      } catch {
        excluded++;
      }
      if (batch.length >= 128) flush();
    }
    flush();
    polls.push({ epoch, samples: ids.size, excluded, all, opened });
  }
  return { diagnosticOnly: true, start, slots, polls };
}

export function compare(log, parts, status = {}) {
  const polls = new Map(), modes = {};
  for (const part of parts) {
    check(part.diagnosticOnly === true && isEpoch(part.start) && part.slots === part.polls.length);
    for (const [i, p] of part.polls.entries()) {
      check(p.epoch === part.start + i * SLOT && !polls.has(p.epoch));
      polls.set(p.epoch, p);
    }
  }
  for (const mode of MODES) modes[mode] = { completed: 0, interrupted: 0, warmup: 0,
    missing: 0, rejected: 0, used: 0, all: counts(), opened: counts() };
  let previous, streak = 0, minRamKiB = null, maxRssKiB = 0;
  for (const [i, slot] of log.entries()) {
    const { epoch, planned_mode: mode, outcome } = slot;
    check(isEpoch(epoch) && (!previous || epoch > previous.epoch) && MODES.includes(mode));
    if (previous?.planned_mode !== mode || epoch !== previous.epoch + SLOT) streak = 0;
    previous = slot;
    if (Number.isSafeInteger(slot.min_ram_kib)) minRamKiB = Math.min(minRamKiB ?? Infinity, slot.min_ram_kib);
    if (Number.isSafeInteger(slot.peak_rss_kib)) maxRssKiB = Math.max(maxRssKiB, slot.peak_rss_kib);
    const m = modes[mode];
    if (outcome !== "complete") {
      m.interrupted++;
      streak = 0;
      continue;
    }
    m.completed++;
    const p = polls.get(epoch);
    if (!p || (!p.samples && !p.excluded)) { m.missing++; streak = 0; continue; }
    if (p.excluded !== 0 || !Number.isSafeInteger(p.samples) || p.samples < 1 || p.samples >= 2400 || p.samples === 1200) {
      m.rejected++; streak = 0; continue;
    }
    const next = log[i + 1];
    const handoff = next?.epoch === epoch + SLOT ? next.handoff :
      status.phase === "finished" && status.first_epoch + (status.slots - 1) * SLOT === epoch
        ? status.final_handoff : null;
    if (!handoff || handoff.facts !== p.samples || handoff.input_capped !== 0 ||
        handoff.dropped_groups !== 0 || (["baseline", "dns"].includes(mode) && p.opened.host > 0)) {
      m.rejected++; streak = 0; continue;
    }
    if (++streak <= 2) { m.warmup++; continue; }
    check(p.opened.bytes <= p.all.bytes);
    add(m.all, p.all);
    add(m.opened, p.opened);
    m.used++;
  }
  for (const m of Object.values(modes)) {
    m.all = result(m.all);
    m.opened = result(m.opened);
  }
  return { diagnosticOnly: true, logged: log.length, minRamKiB, maxRssKiB, modes };
}

if (process.argv[1] === "-" || resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    let output;
    if (cmd === "snapshot" && args.length === 3) {
      const db = new DatabaseSync(args[0], { readOnly: true });
      try {
        db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000; PRAGMA cache_size=-4096");
        output = snapshot(db, Number(args[1]), Number(args[2]));
      } finally { db.close(); }
    } else if (cmd === "compare" && args.length >= 3) {
      const read = f => readFileSync(f, "utf8").trim();
      const log = read(args.shift()).split("\n").filter(Boolean).map(s => JSON.parse(s));
      const status = JSON.parse(read(args.shift()));
      check(status.first_epoch === log[0]?.epoch && Number.isInteger(status.slots) && log.length <= status.slots);
      output = compare(log, args.map(f => JSON.parse(read(f))), status);
    } else throw new Error();
    console.log(JSON.stringify(output));
  } catch {
    console.error("Could not verify the name trial data. Check inputs and polling intervals.");
    process.exitCode = 1;
  }
}
