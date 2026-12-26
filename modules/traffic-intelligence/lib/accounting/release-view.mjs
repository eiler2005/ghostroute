import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

const metrics = ["domains", "applications"];
const statuses = ["pass", "below_minimum", "insufficient", "invalid", "unavailable"];
const states = ["normal", "provisional", "confirmed", "recovering", "recovered", "insufficient"];
const revision = s => typeof s === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(s);
const iso = s => typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const count = n => Number.isSafeInteger(n) && n >= 0;
const pct = n => n === null || (Number.isFinite(n) && n >= 0 && n <= 100);
const delta = n => n === null || (Number.isFinite(n) && Math.abs(n) <= 100);
const identifiers = ["release", "collector", "nameEvidence", "applicationCatalog", "classifier", "qualityPolicy"];
const reasons = ["poll_gap", "low_volume", "stale_or_future", "poll_limit", "receipt_mismatch", "missing_receipts",
  "duplicate_poll", "invalid_totals", "unknown_revision", "warming_up"];
const projection = (row, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]]));
const counters = ["flowBytes", "namedBytes", "appBytes", "uploadBytes", "downloadBytes",
  "tcpBytes", "udpBytes", "backgroundBytes", "providerBytes", "gapBytes"];

function publicFields(r) {
  const events = (r.events ?? []).map(e => {
    if (!count(e.time) || e.time > 8.64e15 || ![...states, "activation", "invalid", "worker", "io", "timeout",
      "snapshot"].includes(e.kind) || (e.field !== undefined && !metrics.includes(e.field)) ||
      (e.release !== undefined && !revision(e.release))) throw new Error();
    return projection(e, ["time", "kind", "release", "field"]);
  });
  const releases = (r.releases ?? []).map(row => {
    if (!revision(row.release) || !row.policies.every(revision) || !row.collectors.every(revision) ||
        !count(row.polls) || !metrics.every(k => pct(row[k]))) throw new Error();
    return projection(row, ["release", ...metrics, "polls", "policies", "collectors"]);
  });
  return {
    ...projection(r, ["qualitySchemaVersion", "generatedAt", "observedAt", "polls", "reasons"]),
    versions: projection(r.versions, identifiers),
    quality: projection(r.quality, ["integrity", "overall", ...metrics]),
    current: projection(r.current, [...metrics, "appTotal", "udpShare"]),
    trend: Object.fromEntries(metrics.map(k => [k, projection(r.trend[k], ["state", "severity", "baseline", "drop", "shifted"])])),
    periods: r.periods.map(p => ({
      ...projection(p, ["days", "polls", ...metrics, ...counters]),
      points: p.points.map(point => projection(point, ["at", "release", ...metrics])),
    })),
    comparison: r.comparison && projection(r.comparison, ["before", "after", ...metrics]),
    events, releases,
  };
}

function read(base, file) {
  const fd = openSync(join(base, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024 ||
        (file === "release-quality.json" && (stat.mode & 0o077))) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

// The view and CLI never infer a pass from an old report after a failed generation.
export function readReleaseQuality(base, now = Date.now()) {
  try {
    if (!lstatSync(base).isDirectory()) return null;
    const r = read(base, "release-quality.json");
    if (r?.qualitySchemaVersion !== 1 || !iso(r.generatedAt) || (r.observedAt !== null && !iso(r.observedAt)) ||
        Date.parse(r.generatedAt) > now + 30_000 || Date.parse(r.observedAt) > Date.parse(r.generatedAt) + 30_000 ||
        !count(r.polls) || r.polls > 9 || !Array.isArray(r.reasons) || r.reasons.length > 12 ||
        !r.reasons.every(reason => reasons.includes(reason)) || !identifiers.every(k => revision(r.versions[k])) ||
        ![...metrics, "overall", "integrity"].every(k => statuses.includes(r.quality[k])) ||
        (r.quality.overall === "pass" && (r.polls !== 9 || !r.observedAt || r.reasons.length ||
          r.current.domains < 45 || r.current.applications < 80 || r.versions.release === "unknown" ||
          r.versions.collector === "unknown" || [...metrics, "integrity"].some(k => r.quality[k] !== "pass"))) ||
        ![...metrics, "appTotal", "udpShare"].every(k => pct(r.current[k])) ||
        !metrics.every(k => states.includes(r.trend[k].state) && [null, "warning", "critical"].includes(r.trend[k].severity) &&
          pct(r.trend[k].baseline) && delta(r.trend[k].drop) && typeof r.trend[k].shifted === "boolean") ||
        !Array.isArray(r.periods) || r.periods.length !== 5 ||
        !r.periods.every((p, i) => p.days === [1, 7, 14, 30, 90][i] && pct(p.domains) && pct(p.applications) &&
          count(p.polls) && counters.every(k => !Object.hasOwn(p, k) || count(p[k])) &&
          Array.isArray(p.points) && p.points.length <= 365 &&
          p.points.every(q => iso(q.at) && revision(q.release) && pct(q.domains) && pct(q.applications))) ||
        (r.comparison !== null && (!revision(r.comparison.before) || !revision(r.comparison.after) ||
          !metrics.every(k => delta(r.comparison[k]))))) return null;
    let failure = null;
    try {
      if (read(base, "latest.json").generatedAt !== r.generatedAt) failure = "io";
      if (lstatSync(join(base, "release-active.json"), { throwIfNoEntry: false })) {
        const active = read(base, "release-active.json");
        if (active.release !== r.versions.release || !Number.isSafeInteger(active.since) ||
            active.since > Date.parse(r.generatedAt)) failure = "worker";
      }
      if (lstatSync(join(base, "watch-state.json"), { throwIfNoEntry: false })) {
        const code = read(base, "watch-state.json")?.failure;
        failure = ["snapshot", "timeout", "worker"].includes(code) ? code : "io";
      }
    } catch { failure = "io"; }
    const age = now - Math.min(Date.parse(r.generatedAt), Date.parse(r.observedAt ?? r.generatedAt));
    const freshness = failure ? "failed" : age > 45 * 60_000 ? "stale" : age > 10 * 60_000 ? "delayed" : "fresh";
    if (freshness !== "fresh") {
      const status = failure === "snapshot" ? "invalid" : freshness === "delayed" ? "insufficient" : "unavailable";
      r.quality = { integrity: status, domains: status, applications: status, overall: status };
    }
    return { ...publicFields(r), freshness, failure };
  } catch {
    return null;
  }
}

export function loadReleaseQuality(dataDir, now = Date.now()) {
  return readReleaseQuality(join(dataDir, "traffic-types"), now);
}
