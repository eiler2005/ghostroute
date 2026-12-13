import { isIPv4 } from "node:net";
import { classifyAppFamily, isClientAppMatch } from "./app-family.mjs";

export function bytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error();
  return value;
}

function empty() {
  return { dns: 0, host: 0, app: 0, apps: new Map() };
}

function details(total, { dns, host, app, apps }) {
  const domain = bytes(dns + host);
  if (app > domain || domain > total) throw new Error();
  const pct = n => total ? Math.round(n * 1000 / total) / 10 : null;
  return {
    coverage: { bytes: total, dns_bytes: dns, host_bytes: host, domain_bytes: domain, app_bytes: app,
      dns_pct: pct(dns), domain_pct: pct(domain), app_pct: pct(app) },
    apps: Object.fromEntries([...apps].sort((a, b) => b[1] - a[1])),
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
    Object.assign(client, details(client.total, own));
  }
  if (report.measured_bytes === null ? report.clients.length : bytes(report.measured_bytes) !== total) {
    throw new Error();
  }
  return { ...report, diagnostic_only: true, ...details(report.measured_bytes, all) };
}
