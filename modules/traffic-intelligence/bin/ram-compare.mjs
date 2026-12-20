#!/usr/bin/env node
// Compare clocks and counters. The observers do not see identical flows.
import { readFileSync } from "node:fs";
import { bytes } from "../lib/client-day.mjs";
import { observedInterval } from "../lib/traffic-quality.mjs";

const keys = ["measured", "up", "down", "tcp", "udp", "dns", "tls", "quic", "named",
  "app_named", "app_without_name", "app", "unnamed_tcp", "unnamed_udp"];

function check(c) {
  if (c.measured !== c.up + c.down || c.measured !== c.tcp + c.udp ||
      c.named !== c.dns + c.tls + c.quic || c.measured !== c.named + c.unnamed_tcp + c.unnamed_udp ||
      c.unnamed_tcp > c.tcp || c.unnamed_udp > c.udp ||
      c.app_named > c.named || c.app_without_name > c.measured - c.named ||
      c.app !== c.app_named + c.app_without_name) throw new Error();
  return c;
}

function snapshot(r, lag = 15) {
  // A bounded DNS control retry can finish after the actual counter snapshot.
  // Never move a measurement boundary to the later publication timestamp.
  const timed = Object.hasOwn(r, "sample_end") || Object.hasOwn(r, "sample_start");
  const start = bytes(timed ? r.sample_start : r.start);
  const end = bytes(timed ? r.sample_end : r.updated);
  if (!["trial", "day", "finished"].includes(r.status) || !bytes(r.start) ||
      !bytes(r.windows) || r.windows > 1440 || r.wan_windows !== r.windows ||
      r.gaps !== 0 || r.missing !== 0 || r.host_losses !== 0 || r.quic_enabled !== true ||
      (timed && (r.host_active !== true || r.tls_active !== true || r.host_partial_windows !== 0)) ||
      start < r.start || start - r.start > 15 || end > bytes(r.updated) || r.updated - end > lag ||
      Math.abs(bytes(r.observed_s) - 60 * r.windows) > 4 ||
      Math.abs(end - start - r.observed_s) > 4) throw new Error();
  // The Python Counter omits zero-valued keys.
  return check(Object.fromEntries(keys.map(k => [k, Object.hasOwn(r.bytes,k) ? bytes(r.bytes[k]) : 0])));
}

function coverage(total, up, down, dns, named, namedApps, apps, unnamedUdp) {
  const pct = (n, base = total) => base ? Math.round(n / base * 10000) / 100 : null;
  return { total, up, down, dns, named, namedApps, apps, unnamedUdp,
    dnsPct: pct(dns), namedPct: pct(named), appsOfNamedPct: pct(namedApps, named),
    appsOfAllPct: pct(apps), unnamedUdpPct: pct(unnamedUdp) };
}

function accounting(pilot, report) {
  if (pilot.diagnostic_only !== true || pilot.accounting_only !== true ||
      pilot.status !== "finished" || !["complete", "duration"].includes(pilot.reason) ||
      (Object.hasOwn(pilot, "accounting_minutes") && ![60, 90, 180].includes(pilot.accounting_minutes)) ||
      !Object.hasOwn(pilot, "sample_start") || !Object.hasOwn(pilot, "sample_end") ||
      pilot.windows < 5 || pilot.windows > (pilot.accounting_minutes ?? 90)) throw new Error();
  // A duration finish can publish up to 75s after the last accepted minute.
  const c = snapshot(pilot, pilot.reason === "duration" ? 75 : 15);
  const rows = pilot.accounting_intervals;
  if (!Array.isArray(rows) || rows.length !== pilot.windows) throw new Error();
  let up = 0, down = 0;
  for (const [i, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length !== 4 ||
        !row.every(n => Number.isSafeInteger(n) && n >= 0) ||
        row[1] - row[0] < 56 || row[1] - row[0] > 64 ||
        row[0] !== (i ? rows[i-1][1] : bytes(pilot.sample_start))) throw new Error();
    up += row[2]; down += row[3];
  }
  if (rows.at(-1)[1] !== bytes(pilot.sample_end) || !Number.isSafeInteger(up) ||
      !Number.isSafeInteger(down) || up !== c.up || down !== c.down) throw new Error();
  const edges = [rows[0][0], ...rows.map(r => r[1])].map(s => s * 1000);
  const samples = report?.traffic_evidence?.flow_samples ?? [];
  const times = [...new Set(samples.map(s =>
    typeof s.ts === "string" && s.ts.endsWith("Z") ? Date.parse(s.ts) : NaN))].sort((a,b) => a-b);
  if (!times.length || times.some(t => !Number.isFinite(t))) throw new Error();
  // Nearest minute edge within an inclusive 30s; an exact tie keeps the earlier edge.
  const nearest = t => {
    let best = -1;
    for (const [i, e] of edges.entries()) {
      const d = Math.abs(t - e);
      if (d <= 30_000 && (best < 0 || d < Math.abs(t - edges[best]))) best = i;
    }
    return best;
  };
  const matched = times.map(nearest).filter(i => i >= 0);
  if (!matched.length) throw new Error();
  const first = Math.min(...matched), last = Math.max(...matched);
  if (last - first < 5 || (last - first) % 5) throw new Error();
  const start = edges[first], end = edges[last];
  // Validate the full aligned range once; never retry a subrange on invalidity.
  const { polls, up: factUp, down: factDown } = observedInterval(report, start, end);
  const inside = times.filter(t => t >= start - 30_000 && t <= end + 30_000);
  if (polls * 5 !== last - first || inside.length !== polls + 1 ||
      inside.some((t, k) => Math.abs(t - edges[first + 5 * k]) > 30_000)) throw new Error();
  // observedInterval checks deltas after the anchor. Also reject an ambiguous
  // or capped anchor before treating its timestamp as a usable boundary.
  const ids = new Set();
  let anchors = 0;
  for (const sample of samples) {
    const time = Date.parse(sample.ts);
    if (time < inside[0] || time > inside.at(-1)) continue;
    if (!sample.sample_id || ids.has(sample.sample_id)) throw new Error();
    ids.add(sample.sample_id);
    if (time === inside[0]) anchors++;
  }
  if (!anchors || anchors === 1200 || anchors >= 2400) throw new Error();
  const leftSkewS = (inside[0] - start) / 1000, rightSkewS = (inside.at(-1) - end) / 1000;
  const span = rows.slice(first, last);
  const pilotUp = span.reduce((s, r) => s + r[2], 0), pilotDown = span.reduce((s, r) => s + r[3], 0);
  const surplus = (total, i, facts) => Math.max(0, total - facts -
    (leftSkewS > 0 ? rows[first][i] : 0) - (rightSkewS < 0 ? rows[last-1][i] : 0));
  return {
    diagnosticOnly: true, sameFlowPopulation: false, polls, windows: last - first,
    omittedMinutes: pilot.windows - (last - first), start: start / 1000, end: end / 1000,
    leftSkewS, rightSkewS,
    pilot: { up: pilotUp, down: pilotDown }, facts: { up: factUp, down: factDown },
    pilotSurplusBeyondTiming: { up: surplus(pilotUp, 2, factUp), down: surplus(pilotDown, 3, factDown) },
  };
}

try {
  if (process.argv.length !== 4) throw new Error();
  if (process.argv[2] === "--accounting") {
    const pilot = JSON.parse(readFileSync(process.argv[3], "utf8"));
    const report = JSON.parse(readFileSync(0, "utf8"));
    console.log(JSON.stringify(accounting(pilot, report)));
  } else {
    const [a, b] = process.argv.slice(2).map(f => JSON.parse(readFileSync(f, "utf8")));
    const first = snapshot(a), last = snapshot(b);
    const windows = b.windows - a.windows;
    if (a.start !== b.start || a.sample_start !== b.sample_start || windows <= 0 || windows % 5) throw new Error();
    const start = a.sample_end ?? a.updated, end = b.sample_end ?? b.updated;
    const c = check(Object.fromEntries(keys.map(k => [k, bytes(last[k] - first[k])])));
    const wan = { rx: bytes(bytes(b.wan_rx) - bytes(a.wan_rx)), tx: bytes(bytes(b.wan_tx) - bytes(a.wan_tx)) };
    const report = JSON.parse(readFileSync(0, "utf8"));
    const { coverage: v, polls, up, down } = observedInterval(report, start * 1000, end * 1000);
    if (polls * 5 !== windows) throw new Error();
    console.log(JSON.stringify({
      diagnosticOnly: true, sameFlowPopulation: false, start, end, polls, windows,
      wan, pilot: coverage(c.measured, c.up, c.down, c.dns, c.named, c.app_named, c.app, c.unnamed_udp),
      facts: coverage(v.flowBytes, up, down, v.dns.namedBytes, v.destinations.identifiedBytes,
        v.applications.identifiedCatalogBytes, v.applications.attributedBytes, v.unidentified.byTransport.udp),
    }));
  }
} catch {
  console.error(process.argv[2] === "--accounting"
    ? "Expected one finished accounting-only RAM pilot and traffic-facts v3 with evidence on stdin."
    : "Expected two complete aligned RAM reports from one run and traffic-facts v3 with evidence on stdin.");
  process.exitCode = 1;
}
