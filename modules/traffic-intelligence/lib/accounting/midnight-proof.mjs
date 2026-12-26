import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bucketStartUtc, toMskKey } from "./time/window.mjs";

const minute = 60_000;
const iso = time => new Date(time).toISOString();
const count = n => Number.isSafeInteger(n) && n >= 0;
const fields = ["facts", "flowBytes", "uploadBytes", "downloadBytes", "namedBytes", "appBytes", "tcpBytes", "udpBytes"];

// A valid interval contains fewer than 18 × 2,400 facts. Hitting this limit
// forces a failed count or an extra timestamp, never a truncated success.
export const midnightSql = `
  select event_ts_utc, count(*) as facts, sum(bytes) as flowBytes,
         sum(bytes_up) as uploadBytes, sum(bytes_down) as downloadBytes,
         min(typeof(bytes_up) = 'integer' and typeof(bytes_down) = 'integer'
           and bytes_up >= 0 and bytes_down >= 0 and bytes = bytes_up + bytes_down) as balanced
  from (
    select event_ts_utc, bytes, bytes_up, bytes_down from traffic_facts indexed by idx_traffic_facts_expiry
    where evidence_level = 'flow_sample' and coalesce(nullif(event_ts_utc, ''), collected_at) >= ?
      and coalesce(nullif(event_ts_utc, ''), collected_at) < ?
    limit 43200
  ) group by event_ts_utc order by event_ts_utc limit 19`;

function readJson(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function reconcile(dataDir, history, midnight) {
  const start = midnight - 30 * minute, end = midnight + 60 * minute;
  if (history.qualitySchemaVersion !== 1 || !Array.isArray(history.recent) || history.recent.length > 2017 ||
      !history.recent.every(p => count(p.time))) return { reason: "invalid_history" };
  const polls = history.recent.filter(p => p.time >= start && p.time < end).sort((a, b) => a.time - b.time);
  const db = new DatabaseSync(join(dataDir, "ghostroute.db"), { readOnly: true, timeout: 0 });
  let rows;
  try {
    rows = db.prepare(midnightSql).all(iso(start), iso(end));
  } finally { db.close(); }
  const counts = { historyPolls: polls.length, ledgerPolls: rows.length };
  if (polls.length !== 18 || rows.length !== 18) return { ...counts, reason: "poll_count" };
  const totals = Object.fromEntries(fields.map(key => [key, 0]));
  for (const [i, p] of polls.entries()) {
    const row = rows[i];
    if (p.time % 1000 || Math.abs(p.time - (start + (5 * i + 1) * minute)) > 30_000 ||
        (i && Math.abs(p.time - polls[i - 1].time - 5 * minute) > 30_000) ||
        row.event_ts_utc !== iso(p.time)) return { ...counts, reason: "timestamp" };
    if (p.verified !== true || !fields.every(k => count(p[k])) || !p.facts || p.facts === 1200 || p.facts >= 2400 ||
        p.appBytes > p.namedBytes || p.namedBytes > p.flowBytes || p.tcpBytes + p.udpBytes !== p.flowBytes ||
        p.uploadBytes + p.downloadBytes !== p.flowBytes || row.balanced !== 1 || row.facts !== p.facts ||
        row.flowBytes !== p.flowBytes || row.uploadBytes !== p.uploadBytes || row.downloadBytes !== p.downloadBytes) {
      return { ...counts, reason: "mismatch" };
    }
    for (const key of fields) totals[key] += p[key];
  }
  if (!Object.values(totals).every(count)) return { ...counts, reason: "overflow" };
  return { ...counts, beforeMidnight: 6, afterMidnight: 12, totals };
}

// Only a successful check closes the day. Missing inputs can arrive on the next full run.
export function publishMidnightProof(dataDir, now = Date.now()) {
  const midnight = Date.parse(bucketStartUtc(now, "day"));
  if (now < midnight + 100 * minute || now >= midnight + 240 * minute) return null;
  const dayMsk = toMskKey(now);
  const file = join(dataDir, "traffic-midnight.json");
  const history = join(dataDir, "traffic-types", "release-history.json");
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    if (!lstatSync(join(dataDir, "traffic-types"), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(history, { throwIfNoEntry: false })) return null;
    try {
      const prior = readJson(file, 4096);
      if (prior.dayMsk === dayMsk && prior.status === "pass") return null;
    } catch { /* No readable proof yet. */ }
    let result;
    try {
      result = reconcile(dataDir, readJson(history, 6 * 1024 * 1024), midnight);
    } catch { result = { reason: "unavailable" }; }
    const proof = { schemaVersion: 1, dayMsk, checkedAt: iso(now), status: result.reason ? "partial" : "pass", ...result };
    writeFileSync(temp, JSON.stringify(proof) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
    return proof;
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* Never fail a completed collection. */ }
    return { status: "partial", reason: "publication" };
  }
}
