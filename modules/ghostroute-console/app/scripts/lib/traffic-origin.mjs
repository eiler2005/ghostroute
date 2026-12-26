import fs from "node:fs";
import path from "node:path";

export function readTrafficOrigin(dataDir) {
  const dir = path.join(dataDir, "traffic-origin");
  const origin = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!origin) return null;
  const file = path.join(dir, "cutoff.txt");
  if (!origin.isDirectory() || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Missing traffic-origin/cutoff.txt");
  }
  const value = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  const cutoff = Date.parse(value);
  if (!Number.isFinite(cutoff) || new Date(cutoff).toISOString().slice(0, 19) + "Z" !== value) {
    throw new Error("Invalid traffic-origin/cutoff.txt, expected YYYY-MM-DDTHH:mm:ssZ");
  }
  return cutoff;
}

// Require the source offset. Date.parse alone accepts local times and rolls
// invalid calendar dates into the next month.
function timestamp(value) {
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return NaN;
  const local = Date.parse(match[1] + "Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== match[1]) return NaN;
  return Date.parse(value);
}

function keepDnsWindow(window, cutoff) {
  // dns-forensics-report emits the local date/hour separately from the
  // first log time. snapshot_created supplies its zone, not its start.
  const key = /^(\d{4}-\d{2}-\d{2})T(\d{2})$/.exec(window?.window_key);
  const zone = /(Z|[+-]\d{2}:?\d{2})$/.exec(window?.snapshot_created);
  if (!key || !zone || typeof window.window_from !== "string" || key[2] !== window.window_from.slice(0, 2)) return false;
  const start = timestamp(key[1] + "T" + window.window_from + zone[1]);
  return start >= cutoff && start <= timestamp(window.snapshot_created);
}

export function filterTrafficOrigin(type, payload, cutoff) {
  if (cutoff === null) return payload;
  if (["traffic_summary", "traffic_evidence", "traffic_facts"].includes(type)) {
    const start = type === "traffic_summary" ? payload.window?.from : payload.window?.start_ts_utc;
    if (!(timestamp(start) >= cutoff)) throw new Error(`${type} predates traffic origin or lacks a start time`);
    if (type === "traffic_facts" && payload.previous_day && !(timestamp(payload.previous_day.start_ts_utc) >= cutoff)) {
      const { previous_day, ...today } = payload;
      return today;
    }
    return payload;
  }
  if (type === "router_rollups") {
    const metrics = { ...payload.collector_metrics };
    for (const key of ["status", "dns_status"]) {
      const line = metrics[key];
      if (line && !(timestamp(line.split("|", 1)[0]) >= cutoff)) metrics[key] = "";
    }
    const keep = row => timestamp(row.window_start_msk) >= cutoff;
    return {
      ...payload, collector_metrics: metrics,
      traffic_totals: payload.traffic_totals.filter(keep),
      traffic_destinations: payload.traffic_destinations.filter(keep),
      dns_rollups: payload.dns_rollups.filter(keep),
    };
  }
  if (type === "live") {
    // Keep the original cursor even when the entire tail predates the reset.
    const keep = row => row?.ts_precision !== "collector_time" && timestamp(row?.ts) >= cutoff;
    return { ...payload, events: payload.events?.filter(keep), route_events: payload.route_events?.filter(keep) };
  }
  if (type === "dns" && !keepDnsWindow(payload.window, cutoff)) {
    // Per-domain counts and rankings cover the entire window and cannot be split.
    return { ...payload, source: { ...payload.source, snapshot: "" },
      window: { total_queries: 0, client_count: 0 },
      clients: [], queries: [], top_domains: [], top_families: [], new_domains: [] };
  }
  return payload;
}
