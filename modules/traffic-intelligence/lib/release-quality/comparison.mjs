import { ratios, sumBytes } from "./criteria.mjs";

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
