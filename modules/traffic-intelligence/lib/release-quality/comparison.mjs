import { balanced, byteFields, ratios, slot, sumBytes } from "./criteria.mjs";

// A newer attribution is meaningful only on the same measurement. Even equal
// aggregates do not prove equal names or establish a catalog improvement.
export function comparePublication(history, detail, start, end) {
  if (history?.qualitySchemaVersion !== 1 || !Array.isArray(history.recent) ||
      history.recent.length > 2017) throw new Error("Invalid release history");
  const result = { equal: 0, namesChanged: 0, categoriesChanged: 0, measurementMismatch: 0,
    unverified: 0, recentOnly: 0, detailOnly: 0 };
  const seen = new Set(), recent = [], paired = [];
  const measurements = ["facts", "flowBytes", "uploadBytes", "downloadBytes", "tcpBytes", "udpBytes"];
  const remaining = new Map(detail);
  for (const p of history.recent) {
    if (!Number.isSafeInteger(p?.time)) throw new Error("Invalid history timestamp");
    if (p.time < start || p.time >= end) continue;
    if (seen.has(slot(p.time))) throw new Error("Duplicate release poll");
    seen.add(slot(p.time));
    const row = remaining.get(p.time);
    remaining.delete(p.time);
    if (p.verified !== true || !balanced(p) || !Number.isSafeInteger(p.facts) ||
        p.facts <= 0 || p.facts === 1200 || p.facts >= 2400) result.unverified++;
    else if (!row) result.recentOnly++;
    else if (!balanced(row) || measurements.some(k => row[k] !== p[k])) result.measurementMismatch++;
    else {
      recent.push(p);
      paired.push(row);
      if (p.namedBytes !== row.namedBytes) result.namesChanged++;
      else if (byteFields.some(k => row[k] !== p[k])) result.categoriesChanged++;
      else result.equal++;
    }
  }
  result.detailOnly = remaining.size;
  result.recent = sumBytes(recent);
  result.detail = sumBytes(paired);
  if (!balanced(result.recent) || !balanced(result.detail)) throw new Error("Invalid paired totals");
  return result;
}

export function releaseSummaries(days, events = []) {
  const groups = Map.groupBy(days, row => row.versions.release);
  return [...groups].map(([release, rows]) => {
    const totals = sumBytes(rows);
    const coherent = new Set(rows.map(r => JSON.stringify(r.versions))).size === 1 &&
      !Object.values(rows[0].versions).includes("unknown");
    const verified = events.some(e => e.kind === "activation" && e.release === release && e.verified === true);
    return { release, coherent, verified, flowBytes: totals.flowBytes, ...ratios(totals),
      polls: rows.reduce((n, r) => n + r.polls, 0),
      policies: [...new Set(rows.map(r => r.versions.qualityPolicy))],
      collectors: [...new Set(rows.map(r => r.versions.collector))] };
  });
}

// Traffic changes between releases. A descriptive delta is never a paired replay.
export function compareReleases(releases, before, after) {
  const a = releases.find(r => r.release === before), b = releases.find(r => r.release === after);
  if (!a || !b || a.coherent === false || b.coherent === false || before === after || [before, after].includes("unknown") ||
      a.policies.length !== 1 || b.policies.length !== 1 || a.policies[0] !== b.policies[0] ||
      a.collectors.length !== 1 || b.collectors.length !== 1 || a.collectors[0] !== b.collectors[0] ||
      a.collectors[0] === "unknown" || a.policies[0] === "unknown") return null;
  const change = key => a[key] == null || b[key] == null ? null : b[key] - a[key];
  return { before, after, domains: change("domains"), applications: change("applications") };
}

export function comparisonConfidence(releases, before, after) {
  const change = compareReleases(releases, before, after);
  if (!change) return "unavailable";
  const pair = [before, after].map(id => releases.find(r => r.release === id));
  return pair.every(r => r.coherent && r.verified && r.polls >= 9 && r.flowBytes > 0) &&
    change.domains != null && change.applications != null ? "observed" : "insufficient";
}
