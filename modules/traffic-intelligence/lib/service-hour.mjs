import { validName } from "./traffic-name-evidence.mjs";
import { NETWORKS } from "./network-catalog.mjs";
import { slot, sumBytes } from "./release-quality/criteria.mjs";

const STEP = 300_000;
const EXACT = new Set(["swcdn.apple.com", "swdownload.apple.com", "updates.cdn-apple.com",
  "updates-http.cdn-apple.com", "appldnld.apple.com", "officecdn-microsoft-com.akamaized.net"]);
const SUFFIXES = [
  ["updates", ["delivery.mp.microsoft.com", "windowsupdate.com"]],
  ["cloud", ["icloud-content.com", "icloud.apple.com", "dropboxusercontent.com", "onedrive.live.com"]],
  ["cdn", ["cloudfront.net", "fastly.net", "akamaihd.net", "edgesuite.net", "edgekey.net"]],
  ["serviceDns", ["apple-dns.net"]],
];

// Only the quality reader's identified callback supplies a name. Recognizing
// a delivery endpoint says nothing about the package, action or foreground app.
export function serviceClass(name, proof) {
  if (!["connection_host", "dns_medium", "dns_high"].includes(proof) || !validName(name)) return "other";
  const host = name.toLowerCase().replace(/\.$/, "");
  if (host.length > 253) return "other";
  if (EXACT.has(host)) return "updates";
  for (const [kind, suffixes] of SUFFIXES) {
    if (suffixes.some(suffix => host === suffix || host.endsWith("." + suffix))) return kind;
  }
  return "other";
}

const counts = () => ({ updates: 0, cloud: 0, cdn: 0, serviceDns: 0, other: 0 });
const networks = () => Object.fromEntries([...NETWORKS.keys(), "unknown"].map(k => [k, 0]));

function inWindow(first, time) {
  const offset = slot(time) - slot(first);
  return Number.isSafeInteger(first) && first > 0 && first % STEP === 60_000 &&
    offset >= 1 && offset <= 12 && Math.abs(time - first - offset * STEP) <= 30_000;
}

export function startServicePoll(hour, time) {
  if (!hour || !inWindow(hour.first, time)) return;
  return { first: hour.first, catalog: !!hour.catalog, high: counts(), medium: counts(),
    fullUdpNetworks: networks() };
}

export function recordService(poll, row) {
  const name = row.dns_qname || row.connection_host;
  const proof = row.destination_confidence;
  const normalize = value => validName(value) ? value.toLowerCase().replace(/\.$/, "") : "";
  const host = normalize(name);
  const conflict = row.sni && normalize(row.sni) !== host;
  const kind = conflict ? "other" : serviceClass(name, proof);
  const strong = proof === "connection_host" || proof === "dns_high";
  const dedicated = kind === "updates" && EXACT.has(host);
  poll[strong && dedicated ? "high" : "medium"][kind] += row.bytes;
}

export function recordUnidentifiedUdp(poll, row, catalog) {
  const key = catalog?.lookup(row.destination_ip);
  poll.fullUdpNetworks[NETWORKS.has(key) ? key : "unknown"] += row.bytes;
}

function merge(total, values) {
  if (Object.keys(values).length !== Object.keys(total).length) throw new Error();
  let sum = 0;
  for (const k of Object.keys(total)) {
    const n = values[k];
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(total[k] + n)) throw new Error();
    total[k] += n;
    sum += n;
  }
  return sum;
}

// Rebuild from retained, verified polls on every read. A quarantined or
// expired receipt takes its category totals with it. Never serialize rows.
export function serviceHourReport(polls) {
  const present = polls.filter(p => p.services !== undefined);
  if (!present.length) return null;
  for (const p of present) if (!inWindow(p.services.first, p.time)) throw new Error();
  const first = present.at(-1).services.first;
  const rows = present.filter(p => p.services.first === first);
  const high = counts(), medium = counts(), fullUdpNetworks = networks();
  let catalogPolls = 0, fullUdpUnnamed = 0, withoutClientDns = 0, probePool = 0;
  const seen = new Set();
  for (const p of rows) {
    const v = p.services;
    if (Object.keys(v).length !== 5 || seen.has(slot(p.time)) ||
        typeof v.catalog !== "boolean" ||
        merge(high, v.high) + merge(medium, v.medium) !== p.namedBytes ||
        merge(fullUdpNetworks, v.fullUdpNetworks) !== p.signals.fullUdpBytes ||
        (!v.catalog && v.fullUdpNetworks.unknown !== p.signals.fullUdpBytes) ||
        p.signals.fullUdpBytes > p.udpBytes || Object.keys(v.high).some(k => k !== "updates" && v.high[k])) throw new Error();
    seen.add(slot(p.time));
    catalogPolls += Number(v.catalog);
    fullUdpUnnamed += p.signals.fullUdpBytes;
    withoutClientDns += p.signals.fullUdpNoClientAnswerBytes;
    probePool += p.signals.fullUdpProbeBytes;
  }
  const { flowBytes, namedBytes, appBytes, udpBytes } = sumBytes(rows);
  const { other: otherNamedBytes, ...mediumCategories } = medium;
  return { first, end: first + 12 * STEP, polls: rows.length, complete: rows.length === 12,
    flowBytes, namedBytes, appBytes, udpBytes, unnamedBytes: flowBytes - namedBytes, otherNamedBytes,
    high: { updates: high.updates }, medium: mediumCategories, fullUdpUnnamed,
    withoutClientDns, probePool, catalogPolls, fullUdpNetworks };
}
