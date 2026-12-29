import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { buildCatalog } from "./pilot-catalog.mjs";
import { createTcpBreakdown, summarizeTcp } from "./pilot-tcp.mjs";
import { ineligibleReason, lookupEvidence, phase } from "./pilot-evidence.mjs";
import { balanced, byteFields, ratios, slot, sumBytes } from "./release-quality/criteria.mjs";
import { resolveApplication, unmatchedCatalogBucket } from "./app-family.mjs";
import { indexTrafficNames, validName } from "./traffic-name-evidence.mjs";
import { trafficDetails } from "./traffic-details.mjs";
import { checkTrafficQuality } from "./traffic-quality.mjs";
import { networkLookup } from "./network-catalog.mjs";
import { udpServices } from "./udp-services.mjs";

function check(ok) {
  if (!ok) throw new Error("pilot comparison rejected");
}
const epochFor = time => (slot(time) - 1) * 300 + 60;
const matches = (a, b) => a && a.facts === b.facts && a.time === b.time && byteFields.every(k => a[k] === b[k]);
const fields = ["additionalNames", "appsOnNewNames", "catalogOnly", "combinedGain", "conflictBytes",
  "unassignedNetworkBytes", "eligibleBytes"];
const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
const pct = n => n === null ? null : Math.round(n * 100) / 100;
function summary(rows) {
  const base = sumBytes(rows);
  const added = Object.fromEntries(fields.map(k => [k, sum(rows, k)]));
  const baseline = ratios(base);
  const candidate = ratios({ ...base, namedBytes: base.namedBytes + added.additionalNames,
    appBytes: base.appBytes + added.combinedGain });
  const catalog = ratios({ ...base, appBytes: base.appBytes + added.catalogOnly });
  const delta = k => baseline[k] === null || candidate[k] === null ? null : pct(candidate[k] - baseline[k]);
  const slots = rows.filter(r => r.reason === "ok" || r.reason === "complete");
  const active = slots.filter(r => r.eligibleBytes > 0 && r.flowBytes >= 10 * 1024 * 1024).length;
  const reasons = {}, network = {};
  for (const point of rows) {
    reasons[point.reason] = (reasons[point.reason] || 0) + 1;
    for (const [k,v] of Object.entries(point.network)) network[k] = (network[k] || 0) + v;
  }
  const memory = rows.map(r => r.minRamKiB).filter(x => x > 0);
  return { polls: rows.length, completed: slots.length, active, reasons, network,
    tcpUnresolved: summarizeTcp(rows.map(r => r.tcpUnresolved)),
    evidence: active >= 3 ? "measured" : "insufficient_volume", ...base, ...added,
    mediaEstimates: { measured: rows.filter(r => r.media).length,
      zoom: rows.reduce((a,r) => a + (r.media?.zoom || 0), 0),
      teams: rows.reduce((a,r) => a + (r.media?.teams || 0), 0) },
    minRamKiB: memory.length ? Math.min(...memory) : null,
    peakRssKiB: Math.max(0, ...rows.map(r => r.peakRssKiB)),
    maxIowaitPct: Math.max(0, ...rows.map(r => r.maxIowaitPct)),
    domains: pct(baseline.domains), apps: pct(baseline.applications), appTotal: pct(baseline.appTotal),
    appsCatalogOnly: pct(catalog.applications), domainsCandidate: pct(candidate.domains),
    appsCandidate: pct(candidate.applications), appTotalCandidate: pct(candidate.appTotal),
    domainDeltaPp: delta("domains"), appDeltaPp: delta("applications"), totalDeltaPp: delta("appTotal") };
}

// The official quality ledger has already been checked by updateOpportunities.
// Replay the identical sample with transient extra metadata. Only counts leave this function.
export function comparePilot(facts, verified, previous, {
  first, lists, media, networks, evidence, now, io, interleaved = false, slots = 60, quality,
}) {
  check(slots === 60 || (interleaved && slots === 288));
  const end = first + slots * 300;
  check(Number.isSafeInteger(first) && first % 300 === 60 && first > 0 && facts.generated_at === verified.generatedAt);
  const pin = createHash("sha256").update(JSON.stringify([lists, media, networks])).digest("hex");
  check(!previous || (previous.first === first && previous.end === end && previous.pin === pin && previous.version === 1 &&
    previous.interleaved === interleaved));
  const confirmed = new Map(verified.polls.map(p => [epochFor(p.time), p]));
  // The rolling report expires the first polls before the daily pilot closes.
  // Recheck stored rows against the longer quality ledger. Only the ordinary
  // paired replay may admit new polls or repair missed evidence.
  const history = new Map();
  if (slots === 288) {
    check(quality?.qualitySchemaVersion === 1 && quality.generatedAt === verified.generatedAt &&
      quality.since === verified.since && isDeepStrictEqual(quality.versions, verified.versions));
    for (const p of quality.recent) {
      const epoch = epochFor(p.time);
      if (epoch < first || epoch >= end) continue;
      check(!history.has(epoch) && p.verified === true && balanced(p) && p.time >= verified.since &&
        isDeepStrictEqual(p.versions, verified.versions));
      history.set(epoch, p);
    }
  }
  const rows = new Map();
  for (const row of previous?.rows ?? []) {
    check(row.epoch >= first && row.epoch < end && row.mode === phase(first, row.epoch, interleaved) && epochFor(row.time) === row.epoch &&
      !rows.has(row.epoch) && balanced(row));
    if (slots === 288) check(matches(history.get(row.epoch), row));
    if (slots === 60 || row.time > now - 86400_000) check(matches(confirmed.get(row.epoch), row));
    rows.set(row.epoch, row);
  }
  const catalog = buildCatalog(lists, now);
  const owner = networkLookup(networks, now);
  const raw = facts.traffic_evidence;
  const names = indexTrafficNames(facts.dns_links, raw.dns_queries);
  const samples = new Map(raw.flow_samples.map(s => [s.sample_id, s]));
  check(samples.size === raw.flow_samples.length);
  const distinct = new Set(), duplicate = new Set();
  for (const s of samples.values()) {
    const k = s.ts + "|" + s.stream_key;
    if (distinct.has(k)) duplicate.add(k);
    distinct.add(k);
  }
  const fresh = new Map(), tcpByEpoch = new Map(), details = trafficDetails();
  let point, item, sample, full;
  const result = checkTrafficQuality(facts, now, {
    ...details,
    observe(row, selected) {
      const t = Date.parse(row.event_ts_utc);
      const epoch = epochFor(t);
      point = null;
      if (epoch >= first && epoch < end && now >= (epoch + 330) * 1000 &&
          confirmed.has(epoch) && (!rows.has(epoch) || rows.get(epoch).reason === "missing")) {
        const mode = phase(first, epoch, interleaved);
        sample = samples.get(row.sample_id);
        full = selected;
        item = evidence.get(epoch);
        check(!item || (item.mode === mode && item.epoch === epoch));
        if (!fresh.has(epoch)) {
          tcpByEpoch.set(epoch, createTcpBreakdown());
          const reason = !item ? "missing" : item.capped || item.dropped ||
            item.facts !== confirmed.get(epoch).facts ? "bad_handoff" : item.reason;
          fresh.set(epoch, { epoch, mode, reason, minRamKiB: item?.min_ram_kib || 0,
            peakRssKiB: item?.peak_rss_kib || 0, maxIowaitPct: item?.max_iowait_pct || 0,
            network: {}, ...Object.fromEntries(fields.map(k => [k, 0])) });
        }
        point = fresh.get(epoch);
      }
      return details.observe(row, selected);
    },
    identified(row, matched, app) {
      details.identified(row, matched, app);
      if (!point) return;
      const name = row.dns_qname || row.connection_host;
      const extra = validName(name) && catalog(name);
      if (!extra) return;
      if (matched) {
        if (extra !== app.app_family) point.conflictBytes += row.bytes;
      } else if (unmatchedCatalogBucket(name, app, row.traffic_class) === "gapBytes") {
        point.catalogOnly += row.bytes;
        point.combinedGain += row.bytes;
      }
    },
    unnamed(row) {
      details.unnamed(row);
      if (!point) return;
      const repeated = duplicate.has(sample.ts + "|" + sample.stream_key);
      if (row.protocol === "tcp") tcpByEpoch.get(point.epoch).observe(row, sample, point.epoch, repeated);
      const network = owner(row.destination_ip);
      if (network) point.network[network] = (point.network[network] || 0) + row.bytes;
      else point.unassignedNetworkBytes += row.bytes;
      if (point.mode === "udp" && !full || point.mode !== "dns" &&
          (row.protocol !== point.mode || Number(row.destination_port) !== 443)) return;
      if (ineligibleReason(row, sample, point.epoch, repeated)) return;
      point.eligibleBytes += row.bytes;
      if (!item || point.reason === "bad_handoff") return;
      const answers = names.byPeer.get(JSON.stringify([row.client_ip, row.destination_ip]));
      const name = lookupEvidence(item, row, sample, full, answers);
      if (!name) return;
      point.additionalNames += row.bytes;
      const { matched, app } = resolveApplication({ ...row, dns_qname: name }, "dns");
      const extra = catalog(name);
      if (matched && extra && extra !== app.app_family) {
        point.conflictBytes += row.bytes;
      } else if (matched) {
        point.appsOnNewNames += row.bytes;
        point.combinedGain += row.bytes;
      } else if (extra && unmatchedCatalogBucket(name, app, row.traffic_class) === "gapBytes") {
        point.combinedGain += row.bytes;
      }
    },
  });
  check(result.coverage && !result.reasons.some(r => !["low_volume", "poll_gap"].includes(r)));
  for (const poll of details.finish(result.coverage).polls) {
    const epoch = epochFor(poll.time), delta = fresh.get(epoch);
    if (!delta || !matches(confirmed.get(epoch), poll)) continue;
    if (slots === 288) check(matches(history.get(epoch), poll));
    check(balanced(poll) && poll.namedBytes + delta.additionalNames <= poll.flowBytes &&
      delta.catalogOnly <= poll.gapBytes && delta.combinedGain <= delta.catalogOnly + delta.additionalNames);
    const hints = udpServices(facts, media, { now, since: poll.time, until: poll.time });
    rows.set(epoch, { ...poll, ...delta, tcpUnresolved: tcpByEpoch.get(epoch).finish(), media: hints.available ?
      { zoom: hints.byService.zoom.bytes, teams: hints.byService.teams.bytes } : null });
  }
  const ordered = [...rows.values()].sort((a,b) => a.time - b.time);
  const due = Math.max(0, Math.min(slots, Math.floor((now / 1000 - first - 30) / 300)));
  const final = now >= (end + 720) * 1000;
  check(ordered.length <= slots);
  const byPhase = Object.fromEntries(["dns","udp","tcp"].map(k => [k, summary(ordered.filter(row => row.mode === k))]));
  const total = summary(ordered);
  const sufficient = Object.values(byPhase).every(p => p.evidence === "measured");
  const status = !final ? "running" : ordered.length !== slots ? "incomplete" :
    !sufficient || ordered.some(r => ["missing", "missed", "bad_handoff"].includes(r.reason)) ? "inconclusive" : "closed";
  return { diagnosticOnly: true, version: 1, revision: lists.revision, pin, first, end, final, interleaved,
    processedAt: now, verifiedMain: ordered.length, completedShadow: total.completed, missingMain: Math.max(0, due - ordered.length),
    missingShadow: ordered.filter(r => ["missing", "missed"].includes(r.reason)).length, io: io ?? previous?.io ?? null,
    status, total, byPhase, rows: ordered };
}
