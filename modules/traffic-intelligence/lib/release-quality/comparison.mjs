import { ratios, sumBytes } from "./criteria.mjs";

export function releaseSummaries(days) {
  const groups = Map.groupBy(days, row => row.versions.release);
  return [...groups].map(([release, rows]) => {
    const totals = sumBytes(rows);
    return { release, ...ratios(totals), polls: rows.reduce((n, r) => n + r.polls, 0),
      policies: [...new Set(rows.map(r => r.versions.qualityPolicy))],
      collectors: [...new Set(rows.map(r => r.versions.collector))] };
  });
}

// Traffic changes between releases. A descriptive delta is never a paired replay.
export function compareReleases(releases, before, after) {
  const a = releases.find(r => r.release === before), b = releases.find(r => r.release === after);
  if (!a || !b || before === after || [before, after].includes("unknown") ||
      a.policies.length !== 1 || b.policies.length !== 1 || a.policies[0] !== b.policies[0] ||
      a.collectors.length !== 1 || b.collectors.length !== 1 || a.collectors[0] !== b.collectors[0] ||
      a.collectors[0] === "unknown") return null;
  const change = key => a[key] == null || b[key] == null ? null : b[key] - a[key];
  return { before, after, domains: change("domains"), applications: change("applications") };
}
