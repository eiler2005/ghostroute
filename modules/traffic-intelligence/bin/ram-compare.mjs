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

function snapshot(r) {
  // A bounded DNS control retry can finish after the actual counter snapshot.
  // Never move a measurement boundary to the later publication timestamp.
  const timed = Object.hasOwn(r, "sample_end") || Object.hasOwn(r, "sample_start");
  const start = bytes(timed ? r.sample_start : r.start);
  const end = bytes(timed ? r.sample_end : r.updated);
  if (!["trial", "day", "finished"].includes(r.status) || !bytes(r.start) ||
      !bytes(r.windows) || r.windows > 1440 || r.wan_windows !== r.windows ||
      r.gaps !== 0 || r.missing !== 0 || r.host_losses !== 0 || r.quic_enabled !== true ||
      (timed && (r.host_active !== true || r.tls_active !== true || r.host_partial_windows !== 0)) ||
      start < r.start || start - r.start > 15 || end > bytes(r.updated) || r.updated - end > 15 ||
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

try {
  if (process.argv.length !== 4) throw new Error();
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
} catch {
  console.error("Expected two complete aligned RAM reports from one run and traffic-facts v3 with evidence on stdin.");
  process.exitCode = 1;
}
