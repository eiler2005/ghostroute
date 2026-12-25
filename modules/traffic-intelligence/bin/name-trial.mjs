#!/usr/bin/env node
// Aggregate retained observations in place. Never export a connection or a name.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coverageCriteria, matchesObservedFlowSample, trafficCoverage } from "../lib/traffic-coverage.mjs";
import { qualifiedName, streamProof } from "../lib/traffic-name-evidence.mjs";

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

function measure(target, facts, samples) {
  if (!facts.length) return null;
  const { flowBytes, dns, destinations, applications, byTransport, selectedFullVps } =
    trafficCoverage({ schema_version: 3, traffic_facts: facts,
      ...(samples ? { traffic_evidence: { flow_samples: samples } } : {}) });
  add(target, { bytes: flowBytes, dns: dns.namedBytes, host: destinations.connectionHostBytes,
    named: destinations.identifiedBytes, apps: applications.identifiedCatalogBytes,
    tcp: byTransport.tcp.flowBytes, tcpNamed: byTransport.tcp.identifiedBytes,
    udp: byTransport.udp.flowBytes, udpNamed: byTransport.udp.identifiedBytes });
  return selectedFullVps;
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

function selectedSource(fact, sample) {
  const selected = row => row.route_basis === "selected_full_vps" || row.matched_ipset === "GR_A_FULL_VPS";
  if (!selected(fact) && !selected(sample)) return false;
  const matches = row => row.route_source === "ipset" && row.route_basis === "selected_full_vps" &&
    row.matched_ipset === "GR_A_FULL_VPS";
  return matches(fact) && matches(sample) ? true : null;
}

function measuredV2(entries) {
  const facts = entries.map(({ fact }) => fact);
  const population = counts(), selectedUdp = counts();
  // Use the same evidence rule as coverage for confirming a measured source
  // policy. Missing policy evidence leaves this optional cohort unavailable.
  const policy = measure(population, facts, entries.map(({ sample }) => sample));
  if (policy) measure(selectedUdp, entries.filter(({ selected, fact }) => selected && fact.protocol === "udp").map(x => x.fact));
  const up = facts.reduce((sum, fact) => sum + fact.bytes_up, 0);
  return { population, selectedUdp, policy: Boolean(policy), conflict: entries.some(entry => entry.selected === null),
    up, down: population.bytes - up };
}

function accumulateV2(target, entries) {
  const measured = measuredV2(entries);
  add(target.population, measured.population);
  add(target.selectedUdp, measured.selectedUdp);
  target.policy ||= measured.policy;
  target.conflict ||= measured.conflict;
  target.up = sum(target.up, measured.up);
  target.down = sum(target.down, measured.down);
}

function provedDns(fact, sample, row, links, previousLink) {
  if (!fact.dns_link_id || fact.destination !== fact.dns_qname) return false;
  const params = [fact.client_ip, fact.destination_ip, fact.dns_link_id];
  const current = links.all(...params, row.snapshot_id);
  const retained = current.length ? current : previousLink.all(...params);
  if (!retained.length || retained.some(item => item.evidence_json !== retained[0].evidence_json)) return false;
  const stored = retained[0], link = JSON.parse(stored.evidence_json);
  if (link.id !== stored.id || link.client_ip !== stored.client_ip || link.destination_ip !== stored.destination_ip ||
      typeof link.evidence_json !== "string") return false;
  const query = JSON.parse(link.evidence_json).dns_query;
  // The SQL client key is resolved by the ledger, whereas qualifiedName
  // compares the keys from the original fact, sample and nested link.
  const answers = query?.id && query.source !== "connection_registry" ? new Map([[query.id, query]]) : new Map();
  return qualifiedName(fact, sample, link, answers);
}

export function snapshotV2(db, start, slots, capturedAt = Math.floor(Date.now() / 1000)) {
  check(isEpoch(start) && Number.isInteger(slots) && slots >= 1 && slots <= 24 &&
    Number.isSafeInteger(capturedAt) && capturedAt >= start + slots * SLOT + 30);
  const facts = db.prepare(`select fact_id,event_ts_utc,bytes,snapshot_id,
    case when length(evidence_json) <= 65536 then evidence_json end as evidence_json from traffic_facts
    where coalesce(nullif(event_ts_utc,''),collected_at) between ? and ?
    and evidence_level='flow_sample' limit 2401`);
  const linkQuery = `select id,client_ip,destination_ip,
    case when length(evidence_json) <= 65536 then evidence_json end as evidence_json
    from traffic_dns_links where client_ip=? and destination_ip=? and id=?`;
  const links = db.prepare(`${linkQuery} and snapshot_id=? limit 2`);
  // The ledger can retain the original DNS link when a subsequent replay
  // replaces the fact's snapshot id without a new observation.
  const previousLink = db.prepare(`${linkQuery} order by collected_at desc limit 2`);
  const iso = t => new Date(t * 1000).toISOString();
  const polls = [];
  for (let epoch = start; epoch < start + slots * SLOT; epoch += SLOT) {
    const end = epoch + SLOT;
    const entries = [], openedEntries = [], ids = new Set();
    const total = () => ({ population: counts(), selectedUdp: counts(), policy: false, conflict: false, up: 0, down: 0 });
    const all = total(), opened = total();
    let stamp, excluded = 0, unverifiedDnsRows = 0, ineligibleOpenedHostRows = 0;
    function flush() {
      accumulateV2(all, entries);
      accumulateV2(opened, openedEntries);
      entries.length = openedEntries.length = 0;
    }
    for (const row of facts.iterate(iso(end - 30), iso(end + 30))) {
      try {
        const fact = JSON.parse(row.evidence_json);
        const sample = JSON.parse(fact.evidence_json).sample;
        check(fact.fact_id && fact.fact_id === row.fact_id && fact.sample_id &&
          fact.sample_id === sample.sample_id && !ids.has(sample.sample_id) &&
          fact.event_ts_utc === row.event_ts_utc && fact.bytes === row.bytes &&
          fact.evidence_level === "flow_sample" && matchesObservedFlowSample(fact, sample));
        if (fact.connection_host) check(fact.dns_status === "no_match" && !fact.dns_link_id && !fact.dns_qname &&
          streamProof(sample, "flow_host", fact.connection_host));
        check(!stamp || stamp === row.event_ts_utc);
        stamp = row.event_ts_utc;
        const selected = selectedSource(fact, sample);
        if (fact.dns_qname && !provedDns(fact, sample, row, links, previousLink)) {
          unverifiedDnsRows++;
          Object.assign(fact, { dns_qname: "", destination: fact.destination_ip, destination_kind: "ip",
            dns_candidate_domains: undefined });
        }
        ids.add(sample.sample_id);
        const entry = { fact, sample, selected };
        entries.push(entry);
        const birth = Date.parse(sample.connection_start_utc);
        if (sample.connections === 1 && birth >= epoch * 1000 && birth < end * 1000 && birth <= Date.parse(stamp)) {
          openedEntries.push(entry);
          if (fact.connection_host && (selected !== true || fact.protocol !== "udp")) ineligibleOpenedHostRows++;
        }
      } catch {
        excluded++;
      }
      if (entries.length >= 128) flush();
    }
    flush();
    polls.push({
      epoch, observedAt: stamp ? Date.parse(stamp) / 1000 : null, samples: ids.size, excluded,
      all: all.population, opened: opened.population,
      selectedUdpAll: all.policy && !all.conflict ? all.selectedUdp : null,
      selectedUdpOpened: !opened.conflict && (opened.policy || opened.population.bytes === 0 && all.policy && !all.conflict)
        ? opened.selectedUdp : null,
      up: all.up, down: all.down, unverifiedDnsRows, ineligibleOpenedHostRows,
    });
  }
  return { diagnosticOnly: true, version: 2, start, slots, capturedAt, polls };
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

const V2_PLANS = new Map([
  ["admission", Array(12).fill("dns")],
  ["abba", [...Array(6).fill("dns"), ...Array(12).fill("hosts"), ...Array(6).fill("dns")]],
  ["validate-dns", Array(9).fill("dns")],
  ["validate-hosts", Array(9).fill("hosts")],
]);
const SOFT_REASONS = new Set([
  "capture_limit", "clock_changed", "disabled", "disabled_flag", "event_limit", "facts_unavailable",
  "history_limit", "hosts_conflict", "incomplete_observation", "iowait", "iowait_unavailable", "kernel_drops",
  "late", "legacy_conflict", "load", "lock_conflict", "memory", "memory_below_100_mib", "mode_disabled",
  "no_eligible_leases", "no_leases", "not_linux", "not_tmpfs", "observer_error", "output_conflict",
  "packet_limit", "plan_inactive", "policy_unavailable", "publication_timeout", "reader_conflict",
  "reader_no_receipt", "resources_unavailable", "resource_probe_failed", "rss_limit", "runtime_unavailable",
  "scheduler_missing", "signal", "start_memory", "start_window_elapsed", "status_conflict", "swap_enabled",
  "trial_conflict", "unsafe_directory", "unsafe_private_file",
]);
const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const countReason = (breakdown, reason) => { breakdown[reason] = (breakdown[reason] ?? 0) + 1; };
const sum = (a, b) => { check(nonnegative(a) && nonnegative(b) && nonnegative(a + b)); return a + b; };

function completeV2Reader(slot, kind) {
  const admissionMin = (kind === "admission" ? 180 : 200) * 1024;
  return nonnegative(slot.pre_python_ram_kib) && slot.pre_python_ram_kib >= 200 * 1024 &&
    nonnegative(slot.admission?.ram_kib) && slot.admission.ram_kib >= admissionMin &&
    within(slot.admission?.load, 0, 6) && within(slot.admission?.iowait_pct, 0, 10) && slot.admission.iowait_pct < 10 &&
    nonnegative(slot.min_ram_kib) && slot.min_ram_kib >= 150 * 1024 &&
    nonnegative(slot.post_run_ram_kib) && slot.post_run_ram_kib >= 150 * 1024 &&
    within(slot.peak_rss_kib, 1, 32 * 1024) &&
    within(slot.start_s, 0, 25) && within(slot.stop_s, 293, 298) &&
    nonnegative(slot.packets) && nonnegative(slot.source_rows) &&
    (slot.planned_mode === "hosts" || (nonnegative(slot.eligible_dns_rows) && slot.eligible_dns_rows <= slot.source_rows)) &&
    !slot.reason && slot.loss_reason === null && slot.kernel_drops === 0;
}

function observedV2PollIssue(poll, epoch) {
  if (!poll || !poll.samples && !poll.excluded) return "poll_missing";
  if (!within(poll.observedAt, epoch + SLOT - 30, epoch + SLOT + 30)) return "poll_stale";
  if (!Number.isSafeInteger(poll.samples) || poll.samples < 1 || poll.samples === 1200 || poll.samples >= 2400 ||
      poll.excluded !== 0) return "poll_clipped_or_invalid";
  return null;
}

function checkV2PollCounts(poll) {
  const all = counts(), opened = counts();
  add(all, poll.all);
  add(opened, poll.opened);
  check(Object.keys(all).every(key => opened[key] <= all[key]) && sum(poll.up, poll.down) === all.bytes &&
    nonnegative(poll.unverifiedDnsRows) && poll.unverifiedDnsRows <= poll.samples);
  for (const [subset, parent] of [[poll.selectedUdpAll, all], [poll.selectedUdpOpened, opened]]) {
    if (subset === null) continue;
    add(counts(), subset);
    check(subset.bytes === subset.udp && subset.named === subset.udpNamed &&
      Object.keys(parent).every(key => subset[key] <= parent[key]));
  }
  if (poll.selectedUdpAll && poll.selectedUdpOpened) {
    check(Object.keys(all).every(key => poll.selectedUdpOpened[key] <= poll.selectedUdpAll[key]));
  }
}

function completeV2Poll(poll, slot, handoff) {
  const issue = observedV2PollIssue(poll, slot.epoch);
  if (issue) return issue;
  if (handoff?.facts !== poll.samples || handoff.input_capped !== 0 || handoff.dropped_groups !== 0) return "handoff_mismatch";
  if (poll.ineligibleOpenedHostRows !== 0 || (slot.planned_mode === "dns" && poll.opened?.host !== 0)) return "host_contamination";
  checkV2PollCounts(poll);
  return null;
}

function irregularPollSpacing(poll, preceding) {
  return Number.isFinite(preceding?.observedAt) && Math.abs(poll.observedAt - preceding.observedAt - SLOT) > 30;
}

function scoreV2(polls) {
  const all = counts(), opened = counts(), selectedUdpAll = counts(), selectedUdpOpened = counts();
  let allPolicy = true, openedPolicy = true, up = 0, down = 0, unverifiedDnsRows = 0;
  for (const poll of polls) {
    add(all, poll.all);
    add(opened, poll.opened);
    if (poll.selectedUdpAll) add(selectedUdpAll, poll.selectedUdpAll);
    else allPolicy = false;
    if (poll.selectedUdpOpened) add(selectedUdpOpened, poll.selectedUdpOpened);
    else openedPolicy = false;
    up = sum(up, poll.up);
    down = sum(down, poll.down);
    unverifiedDnsRows = sum(unverifiedDnsRows, poll.unverifiedDnsRows);
  }
  return { slots: polls.length, all: result(all), opened: result(opened), up, down, unverifiedDnsRows,
    selectedUdpAll: allPolicy ? result(selectedUdpAll) : null,
    selectedUdpOpened: openedPolicy ? result(selectedUdpOpened) : null };
}

const CONTEXTS = ["quiet", "in-use", "unconfirmed"];

export function contextV2(context, parts) {
  const maxSlots = 288, maxAge = maxSlots * SLOT;
  check(CONTEXTS.includes(context) && parts.length > 0 && parts.length <= maxSlots);
  const startEpoch = parts[0]?.start, polls = [], pollIssues = {};
  let endEpoch = startEpoch;
  for (const part of parts) {
    check(part?.diagnosticOnly === true && part.version === 2 && isEpoch(part.start) &&
      part.start === endEpoch && Array.isArray(part.polls) && part.slots === part.polls.length &&
      part.slots >= 1 && part.slots <= 24 && polls.length + part.slots <= maxSlots);
    endEpoch = part.start + part.slots * SLOT;
    check(Number.isSafeInteger(endEpoch) && Number.isSafeInteger(part.capturedAt) &&
      part.capturedAt >= endEpoch + 30 && part.capturedAt - part.start <= maxAge);
    for (const [i, poll] of part.polls.entries()) {
      check(poll?.epoch === part.start + i * SLOT && nonnegative(poll.samples) && nonnegative(poll.excluded) &&
        (poll.observedAt === null || within(poll.observedAt, 1, Number.MAX_SAFE_INTEGER)) &&
        nonnegative(poll.ineligibleOpenedHostRows) && poll.ineligibleOpenedHostRows <= poll.samples);
      checkV2PollCounts(poll);
      check(poll.samples ? poll.all.bytes >= poll.samples : poll.all.bytes === 0);
      let issue = poll.excluded ? "poll_clipped_or_invalid" : observedV2PollIssue(poll, poll.epoch);
      if (!issue && irregularPollSpacing(poll, polls.at(-1))) issue = "poll_spacing";
      if (issue) countReason(pollIssues, issue);
      polls.push(poll);
    }
  }
  return { diagnosticOnly: true, version: 2, context, startEpoch, endEpoch, slots: polls.length,
    pollIssues, score: Object.keys(pollIssues).length ? null : scoreV2(polls) };
}

function validationV2(ready, kind, start, previous, polls) {
  const recentComparison = previous?.version === 2 && previous.diagnosticOnly === true &&
    previous.kind === "abba" && previous.complete === true && previous.comparisonReady === true &&
    isEpoch(previous.endEpoch) &&
    Number.isSafeInteger(previous.latestCaptureEpoch) && previous.latestCaptureEpoch > previous.endEpoch &&
    start >= previous.latestCaptureEpoch;
  const reference = recentComparison ? "after_abba" : "missing_or_overlapping_abba";
  if (!ready || !recentComparison) return { status: "insufficient", reference };
  const score = scoreV2(polls), { all } = score;
  const blockBytes = [0, 3, 6].map(i => polls.slice(i, i + 3).reduce((n, p) => sum(n, p.all.bytes), 0));
  // A DNS-heavy or TCP-only control cannot qualify the selected UDP reader.
  const priorUdp = previous.modes?.hosts?.score?.selectedUdpOpened;
  if (kind === "validate-hosts" && (previous.selectedUdpComparisonReady !== true ||
      !nonnegative(priorUdp?.bytes) || !nonnegative(priorUdp?.host) || priorUdp.host === 0 ||
      priorUdp.host > priorUdp.bytes || !score.selectedUdpOpened?.host)) {
    return { status: "insufficient", reference, reason: "missing_selected_udp_evidence", blockBytes };
  }
  const { criteria } = coverageCriteria(all.named, all.bytes, all.apps, all.dns);
  const enoughTraffic = blockBytes.every(n => n >= 10 * 1024 * 1024);
  const status = !enoughTraffic ? "insufficient" : criteria.destinationsPass && criteria.appsPass ? "pass" : "below_minimum";
  return { status, reference, mode: V2_PLANS.get(kind)[0], blockBytes, enoughTraffic, ...criteria };
}

export function compareV2(log, parts, status, previous) {
  const plan = V2_PLANS.get(status?.kind), start = status?.first_epoch, end = status?.end_epoch;
  check(plan && isEpoch(start) && status.slots === plan.length && end === start + plan.length * SLOT &&
    ["running", "stopped", "finished"].includes(status.phase));
  const rows = new Map(), polls = new Map(), skipReasons = {}, pollIssues = {}, lossReasons = {};
  let latestCaptureEpoch = null;
  const memory = { minPrePythonKiB: null, minAdmissionKiB: null, minRunningKiB: null,
    minAfterKiB: null, peakRssKiB: null, maxIowaitPct: null };
  function recordMetric(key, value, max = false) {
    if (!nonnegative(value)) return;
    memory[key] = max ? Math.max(memory[key] ?? 0, value) : Math.min(memory[key] ?? Infinity, value);
  }
  for (const row of log) {
    const index = (row.epoch - start) / SLOT;
    check(isEpoch(row.epoch) && plan[index] === row.planned_mode && !rows.has(row.epoch) &&
      ["complete", "skipped"].includes(row.outcome));
    rows.set(row.epoch, row);
    recordMetric("minPrePythonKiB", row.pre_python_ram_kib);
    recordMetric("minAdmissionKiB", row.admission?.ram_kib);
    recordMetric("minRunningKiB", row.min_ram_kib);
    recordMetric("minAfterKiB", row.post_run_ram_kib);
    recordMetric("peakRssKiB", row.peak_rss_kib, true);
    recordMetric("maxIowaitPct", row.max_iowait_pct, true);
  }
  for (const part of parts) {
    check(part.diagnosticOnly === true && part.version === 2 && isEpoch(part.start) &&
      part.start >= start && part.slots === part.polls.length && part.slots > 0 &&
      part.start + part.slots * SLOT <= end && Number.isSafeInteger(part.capturedAt) &&
      part.capturedAt >= part.start + part.slots * SLOT + 30 &&
      part.capturedAt - part.start <= 24 * 3600);
    latestCaptureEpoch = Math.max(latestCaptureEpoch ?? 0, part.capturedAt);
    for (const [i, poll] of part.polls.entries()) {
      check(poll.epoch === part.start + i * SLOT && !polls.has(poll.epoch));
      polls.set(poll.epoch, poll);
    }
  }
  const diagnostics = { packets: 0, droppedPackets: 0, unknownDropSlots: 0, dnsRows: 0, hostRows: 0,
    eligibleDnsRows: 0, unknownEligibleDnsSlots: 0 };
  const slots = plan.map((mode, i) => {
    const epoch = start + i * SLOT, row = rows.get(epoch), poll = polls.get(epoch);
    const handoff = i === plan.length - 1 ? status.final_handoff : rows.get(epoch + SLOT)?.handoff;
    const transition = status.kind === "abba" && [0, 1, 6, 7, 18, 19].includes(i);
    const reason = !row ? "router_receipt_missing" : row.outcome === "skipped" ?
      (SOFT_REASONS.has(row.reason) ? row.reason : "unknown") :
      completeV2Reader(row, status.kind) ? null : "reader_receipt_invalid";
    let issue = completeV2Poll(poll, { epoch, planned_mode: mode }, handoff);
    const preceding = polls.get(epoch - SLOT);
    if (!issue && irregularPollSpacing(poll, preceding)) issue = "poll_spacing";
    if (reason) countReason(skipReasons, reason);
    if (issue) countReason(pollIssues, issue);
    if (row?.loss_reason) countReason(lossReasons, SOFT_REASONS.has(row.loss_reason) ? row.loss_reason : "unknown");
    if (nonnegative(row?.packets)) diagnostics.packets = sum(diagnostics.packets, row.packets);
    if (nonnegative(row?.kernel_drops)) diagnostics.droppedPackets = sum(diagnostics.droppedPackets, row.kernel_drops);
    else diagnostics.unknownDropSlots++;
    const key = mode === "dns" ? "dnsRows" : "hostRows";
    if (nonnegative(row?.source_rows)) diagnostics[key] = sum(diagnostics[key], row.source_rows);
    if (mode === "dns") {
      if (nonnegative(row?.eligible_dns_rows)) diagnostics.eligibleDnsRows = sum(diagnostics.eligibleDnsRows, row.eligible_dns_rows);
      else diagnostics.unknownEligibleDnsSlots++;
    }
    const number = value => nonnegative(value) ? value : null;
    return { epoch, mode, transition, reason, pollIssue: issue,
      resources: { prePythonKiB: number(row?.pre_python_ram_kib), admissionKiB: number(row?.admission?.ram_kib),
        minRamKiB: number(row?.min_ram_kib), postRunKiB: number(row?.post_run_ram_kib),
        peakRssKiB: number(row?.peak_rss_kib), maxIowaitPct: number(row?.max_iowait_pct) },
      capture: { startSeconds: number(row?.start_s), stopSeconds: number(row?.stop_s), packets: number(row?.packets),
        kernelDrops: number(row?.kernel_drops), sourceRows: number(row?.source_rows),
        eligibleDnsRows: number(row?.eligible_dns_rows) },
    };
  });
  // Every slot is assessed, including predefined washout slots. An
  // incomplete run produces diagnostics without a partial coverage score.
  const complete = status.phase === "finished" && slots.every(slot => !slot.reason && !slot.pollIssue);
  const modes = {};
  for (const mode of new Set(plan)) {
    const eligible = slots.filter(slot => slot.mode === mode && !slot.transition);
    modes[mode] = { planned: plan.filter(value => value === mode).length, scored: complete ? eligible.length : 0,
      score: complete ? scoreV2(eligible.map(slot => polls.get(slot.epoch))) : null };
  }
  const blocks = status.kind === "abba" ? [0, 6, 12, 18].map(i => {
    const planned = slots.slice(i, i + 6);
    const included = planned.filter(slot => !slot.transition);
    return { startEpoch: planned[0].epoch, mode: planned[0].mode, planned: planned.length,
      score: complete ? scoreV2(included.map(slot => polls.get(slot.epoch))) : null };
  }) : null;
  const comparisonReady = Boolean(complete && blocks?.every(block => block.score.opened.bytes > 0));
  // A separate data sufficiency check, not an automatic choice of reader.
  const selectedUdpComparisonReady = comparisonReady &&
    blocks.every(({ score }) => score.selectedUdpOpened?.bytes > 0);
  const validation = status.kind.startsWith("validate-") ?
    validationV2(complete, status.kind, start, previous, plan.map((_, i) => polls.get(start + i * SLOT))) : null;
  return { diagnosticOnly: true, version: 2, kind: status.kind, startEpoch: start, endEpoch: end, complete,
    comparisonReady, selectedUdpComparisonReady, validation, latestCaptureEpoch, slots, blocks, modes, memory, skipReasons, pollIssues,
    lossReasons, diagnostics };
}

if (process.argv[1] === "-" || resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    let output;
    if (["snapshot", "snapshot-v2"].includes(cmd) && args.length === 3) {
      const db = new DatabaseSync(args[0], { readOnly: true });
      try {
        db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000; PRAGMA cache_size=-4096");
        const takeSnapshot = cmd === "snapshot-v2" ? snapshotV2 : snapshot;
        output = takeSnapshot(db, Number(args[1]), Number(args[2]));
      } finally { db.close(); }
    } else if (cmd === "context-v2" && args.length >= 2 && args.length <= 289) {
      const [context, ...files] = args;
      check(CONTEXTS.includes(context));
      output = contextV2(context, files.map(file => JSON.parse(readFileSync(file, "utf8"))));
    } else if (["compare", "compare-v2"].includes(cmd) && args.length >= 3) {
      const read = f => readFileSync(f, "utf8").trim();
      const log = read(args.shift()).split("\n").filter(Boolean).map(s => JSON.parse(s));
      const status = JSON.parse(read(args.shift()));
      if (cmd === "compare-v2") {
        let previous;
        if (args.at(-2) === "--after") {
          previous = JSON.parse(read(args.pop()));
          args.pop();
        }
        check(args.length > 0);
        output = compareV2(log, args.map(f => JSON.parse(read(f))), status, previous);
      } else {
        check(status.first_epoch === log[0]?.epoch && Number.isInteger(status.slots) && log.length <= status.slots);
        output = compare(log, args.map(f => JSON.parse(read(f))), status);
      }
    } else throw new Error();
    console.log(JSON.stringify(output));
  } catch {
    console.error("Could not verify the name trial data. Check inputs and polling intervals.");
    process.exitCode = 1;
  }
}
