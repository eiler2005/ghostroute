import { isIPv4 } from "node:net";
import { classifyAppFamily, consensusFamily, isClientAppMatch } from "./app-family.mjs";

export function bytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error();
  return value;
}

function empty() {
  return { dns: 0, host: 0, app: 0, apps: new Map(), shared: 0, consensus: 0, families: new Map() };
}

function details(total, { dns, host, app, apps, shared, consensus, families }) {
  const domain = bytes(dns + host);
  if (app > domain || consensus > shared || bytes(domain + shared) > total) throw new Error();
  const pct = n => total ? Math.round(n * 1000 / total) / 10 : null;
  return {
    coverage: { bytes: total, dns_bytes: dns, host_bytes: host, domain_bytes: domain, app_bytes: app,
      dns_pct: pct(dns), domain_pct: pct(domain), app_pct: pct(app),
      ...(shared && { shared_candidate_bytes: shared, consensus_bytes: consensus,
        app_with_consensus_bytes: app + consensus, app_with_consensus_pct: pct(app + consensus) }) },
    apps: Object.fromEntries([...apps].sort((a, b) => b[1] - a[1])),
    ...(shared && { consensus_apps: Object.fromEntries([...families].sort((a, b) => b[1] - a[1])) }),
  };
}

export function enrich(report) {
  if (report.source !== "conntrack" || !Array.isArray(report.clients)) throw new Error();
  const all = empty();
  let total = 0;
  for (const client of report.clients) {
    if (!isIPv4(client.ip) || typeof client.current !== "boolean" ||
        bytes(client.up) + bytes(client.down) !== bytes(client.total)) throw new Error();
    total = bytes(total + client.total);
    const own = empty();
    const names = client.names === undefined ? [] : client.names;
    if (!Array.isArray(names)) throw new Error();
    const seen = new Set();
    for (const item of names) {
      if (!Array.isArray(item) || item.length !== 3) throw new Error();
      const [source, name, amount] = item;
      if (!["dns_answer", "flow_host"].includes(source) || typeof name !== "string" ||
          name.length > 253 || !/[a-z]/i.test(name) ||
          !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(name) ||
          seen.has(source + ":" + name)) throw new Error();
      seen.add(source + ":" + name);
      if (!bytes(amount)) continue;
      const app = classifyAppFamily(name);
      const matched = isClientAppMatch(name, app);
      for (const sum of [own, all]) {
        if (source === "dns_answer") sum.dns += amount;
        else sum.host += amount;
        if (matched) {
          sum.app += amount;
          sum.apps.set(app.app_family, (sum.apps.get(app.app_family) || 0) + amount);
        }
      }
    }
    // The RAM ledger validates the complete set at birth. Never choose a
    // destination from it, or discard inconvenient members of the set.
    const shared = client.shared === undefined ? [] : client.shared;
    if (!Array.isArray(shared)) throw new Error();
    for (const pair of shared) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error();
      const [domains, amount] = pair;
      if (!bytes(amount) || !Array.isArray(domains) || domains.length < 2 || domains.length > 32 ||
          domains.some((name, i) => typeof name !== "string" || name.length > 253 ||
            !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(name) ||
            (i && name <= domains[i-1]))) throw new Error();
      const key = domains.join(",");
      if (key.length + 2 * domains.length > 384 || seen.has(key)) throw new Error();
      seen.add(key);
      const family = consensusFamily(domains)?.app_family;
      for (const sum of [own, all]) {
        sum.shared = bytes(sum.shared + amount);
        if (family) {
          sum.consensus += amount;
          sum.families.set(family, (sum.families.get(family) || 0) + amount);
        }
      }
    }
    Object.assign(client, details(client.total, own));
  }
  if (report.measured_bytes === null ? report.clients.length : bytes(report.measured_bytes) !== total) {
    throw new Error();
  }
  if (all.shared && all.shared > bytes(report.unnamed_bytes?.shared)) throw new Error();
  return { ...report, diagnostic_only: true, ...details(report.measured_bytes, all) };
}
