import { coverageCriteria } from "../traffic-coverage.mjs";

export const byteFields = ["flowBytes", "namedBytes", "appBytes", "uploadBytes", "downloadBytes",
  "udpBytes", "tcpBytes", "backgroundBytes", "providerBytes", "gapBytes"];

export function emptyBytes() {
  return Object.fromEntries(byteFields.map(key => [key, 0]));
}

export function sumBytes(rows) {
  const total = emptyBytes();
  for (const row of rows) {
    for (const key of byteFields) total[key] += row[key];
  }
  return total;
}

export function balanced(row) {
  return byteFields.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0) &&
    row.uploadBytes + row.downloadBytes === row.flowBytes && row.udpBytes + row.tcpBytes <= row.flowBytes &&
    row.namedBytes <= row.flowBytes &&
    row.appBytes + row.backgroundBytes + row.providerBytes + row.gapBytes === row.namedBytes;
}

const share = (part, total) => total ? 100 * part / total : null;
export function ratios(row) {
  return { domains: share(row.namedBytes, row.flowBytes), applications: share(row.appBytes, row.namedBytes),
    appTotal: share(row.appBytes, row.flowBytes), udpShare: share(row.udpBytes, row.flowBytes),
    unknownShare: share(row.flowBytes - row.namedBytes, row.flowBytes),
    infrastructureShare: share(row.providerBytes, row.flowBytes) };
}

// Polls run one minute after each five-minute boundary. Use the slot for
// deduplication but require an exact timestamp to prove the sampler receipt.
export const slot = time => Math.round((time - 60_000) / 300_000);

// This receipt covers only the latest sampled output cap. There is no
// direction, client, route or name evidence for the omitted groups.
export function clippedVolume(tail, latest) {
  if (!latest || !balanced(latest) || latest.facts !== 2400 || tail?.facts !== latest.facts ||
      new Date(latest.time).toISOString() !== tail.ts || tail.retainedBytes !== latest.flowBytes ||
      !Number.isSafeInteger(tail.droppedGroups) || !Number.isSafeInteger(tail.droppedBytes) ||
      tail.droppedGroups < 1 || tail.droppedBytes < tail.droppedGroups ||
      !Number.isSafeInteger(latest.flowBytes + tail.droppedBytes)) throw new Error("Invalid volume receipt");
  const { time, flowBytes, namedBytes, appBytes } = latest;
  return { time, flowBytes, namedBytes, appBytes, droppedBytes: tail.droppedBytes, droppedGroups: tail.droppedGroups };
}

export function assessRelease(result, rows, receipts, versions, tail) {
  const reasons = new Set(result.reasons);
  const proof = new Map(), slots = new Set();
  let invalid = false;
  const reject = code => { reasons.add(code); invalid = true; };
  if (!Array.isArray(receipts) || !receipts.length) reasons.add("missing_receipts");
  else if (receipts.length > 9) reject("receipt_mismatch");
  else for (const r of receipts) {
    const time = Date.parse(r?.ts);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== r.ts || proof.has(time) ||
        !Number.isInteger(r.facts) || r.facts < 1 || r.facts > 2400) reject("receipt_mismatch");
    else proof.set(time, r.facts);
  }
  const polls = [...rows].sort((a, b) => a.time - b.time);
  for (const row of polls) {
    if (!Number.isSafeInteger(row.time) || slots.has(slot(row.time))) reject("duplicate_poll");
    slots.add(slot(row.time));
    if (!balanced(row)) reject("invalid_totals");
    if (!proof.has(row.time)) reasons.add("missing_receipts");
    else if (proof.get(row.time) !== row.facts) reject("receipt_mismatch");
  }
  let clipped;
  if (tail !== undefined) {
    const latest = polls.at(-1);
    if (invalid || !reasons.has("poll_limit") || proof.has(latest?.time)) throw new Error("Conflicting volume proof");
    clipped = clippedVolume(tail, latest);
  }
  const totals = sumBytes(polls);
  const { flowBytes: f, namedBytes: h, appBytes: a } = totals;
  if (!balanced(totals) || polls.length !== result.polls || f !== result.coverage.flowBytes ||
      h !== result.coverage.destinations.identifiedBytes || a !== result.coverage.applications.identifiedCatalogBytes) {
    reject("invalid_totals");
  }
  const types = result.coverage.trafficTypes;
  if (types != null && (![types.typedBytes, types.tentativeBytes, types.unknownBytes]
    .every(value => Number.isSafeInteger(value) && value >= 0) ||
    types.typedBytes + types.tentativeBytes + types.unknownBytes !== f)) reject("invalid_totals");
  if (polls.length !== 9) reasons.add("poll_gap");
  const integrity = invalid ? "invalid" : reasons.has("missing_receipts") ? "unavailable" :
    [...reasons].some(reason => reason !== "low_volume") ? "insufficient" : "pass";
  const { criteria } = coverageCriteria(h, f, a, result.coverage.dns.namedBytes);
  const stage = (denominator, pass) => invalid ? "invalid" : result.status === "insufficient" || !denominator ?
    "insufficient" : pass ? "pass" : "below_minimum";
  const domains = stage(f, criteria.destinationsPass), applications = stage(h, criteria.appsPass);
  if (versions && [versions.release, versions.collector].includes("unknown")) reasons.add("unknown_revision");
  const overall = integrity !== "pass" ? integrity : reasons.has("unknown_revision") ? "unavailable" :
    [domains, applications].includes("insufficient") ? "insufficient" :
    domains === "pass" && applications === "pass" ? "pass" : "below_minimum";
  return { qualitySchemaVersion: 1, versions, ...(clipped && !invalid ? { clipped } : {}), quality: { integrity, domains, applications, overall },
    appTotalStatus: stage(f, 100n * BigInt(a) >= 36n * BigInt(f)),
    current: { ...ratios(totals), typedShare: types && !invalid ? share(types.typedBytes, f) : null },
    reasons: [...reasons], polls: invalid ? [] : polls.map(p => ({
      ...p, verified: proof.has(p.time) && p.facts !== 1200 && p.facts < 2400,
    })) };
}
