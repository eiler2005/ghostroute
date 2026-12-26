import { isObservedClientApp } from "./app-family.mjs";
import { isDomainLikeLabel, isServiceEvidenceRow } from "./attribution-eligibility.mjs";
export { isProfileCounter, profileUsage, withProfileActivity } from "./profile-activity.mjs";

// Every input row is one destination and source of the selected client, merged
// across matching lanes and non-overlapping buckets by listClientSiteEvidence.
// Domains and apps are two projections. Their byte counts must never be added.
export function clientUsage(evidence, options = {}) {
  const apps = new Map();
  const allDomains = new Set();
  const domains = new Map();
  const selectedFamily = options.family || "";
  let domainBytes = 0;
  let appBytes = 0;
  let conflict = false;
  for (const row of evidence) {
    conflict ||= Boolean(row.accounting_conflict);
    const bytes = Number(row.factual_bytes);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 ||
        ["aggregate_residual", "dns_inferred"].includes(row.attribution_source)) continue;
    const background = isServiceEvidenceRow(row);
    const domain = row.app_source !== "dns_consensus" && isDomainLikeLabel(row.domain)
      ? row.domain.toLowerCase() : "";
    const family = !background && isObservedClientApp(domain, row) ? row.app_family || "" : "";
    const latest = row.latest || row.last_seen_utc || "";
    if (domain) {
      allDomains.add(domain);
      domainBytes += bytes;
      if (!selectedFamily || family === selectedFamily) {
        // A DNS match and a connection host can name the same destination.
        // Group their disjoint byte portions only after applying the app filter.
        const route = row.route || "Unknown";
        const entry = domains.get(domain) || {
          label: domain, family, background, route, latest, bytes: 0, hostBytes: 0,
        };
        entry.bytes += bytes;
        if (row.app_source === "connection_host") entry.hostBytes += bytes;
        if (latest > entry.latest) entry.latest = latest;
        if (entry.route !== route) entry.route = "Mixed";
        if (entry.family !== family || entry.background !== background) {
          entry.family = "Mixed attribution";
          entry.background = false;
        }
        domains.set(domain, entry);
      }
    }
    if (!family) continue;
    const app = apps.get(family) || {
      label: family, bytes: 0, latest: "", domains: [], ambiguousBytes: 0, largest: 0, sample: "",
    };
    app.bytes += bytes;
    appBytes += bytes;
    if (latest > app.latest) app.latest = latest;
    if (domain) {
      app.domains.push(domain);
      if (bytes > app.largest) {
        app.largest = bytes;
        app.sample = domain;
      }
    } else {
      app.ambiguousBytes += bytes;
    }
    apps.set(family, app);
  }
  // A mobile first visit with measured domains but no recognized apps opens on
  // domains. An explicit Apps choice still opens the empty Apps tab.
  const showDomains = options.view === "domains" || Boolean(selectedFamily) ||
    Boolean(options.fallbackDomains && options.view !== "apps" && apps.size === 0 && allDomains.size > 0);
  const query = String(options.query || "").trim().toLowerCase();
  const result = showDomains
    ? Array.from(domains.values()).filter(row => !query || row.label.includes(query) || row.family.toLowerCase().includes(query))
    : Array.from(apps.values()).filter(row => !query || row.label.toLowerCase().includes(query) ||
        row.domains.some(name => name.includes(query)));
  const byBytes = (a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label);
  result.sort(options.recent ? (a, b) => b.latest.localeCompare(a.latest) || byBytes(a, b) : byBytes);
  const pageSize = 8;
  const pages = Math.max(1, Math.ceil(result.length / pageSize));
  const page = Math.min(pages, Math.max(1, Number.parseInt(options.page, 10) || 1));
  return {
    showDomains, appCount: apps.size, domainCount: allDomains.size, appBytes, domainBytes,
    appOnlyBytes: apps.get(selectedFamily)?.ambiguousBytes || 0, conflict,
    rows: result.slice((page - 1) * pageSize, page * pageSize),
    total: result.length, page, pages,
  };
}
