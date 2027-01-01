import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

const metrics = ["domains", "applications"];
const statuses = ["pass", "below_minimum", "insufficient", "invalid", "unavailable"];
const states = ["normal", "provisional", "confirmed", "recovering", "recovered", "insufficient"];
const revision = s => typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);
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

const extraRates = ["appTotal", "unknownShare", "infrastructureShare"];
const directions = ["improving", "stable", "declining", "regression", "unknown"];
const timestamp = n => count(n) && n <= 8.64e15;

// A period and the recent snapshot use the same disjoint, named-byte buckets.
// Older snapshots may have only a total. Do not invent a zero for missing data.
export function namedTraffic(row, partition = row) {
  const { flowBytes, namedBytes, appBytes } = row ?? {};
  const { backgroundBytes, providerBytes, gapBytes } = partition ?? {};
  if (![flowBytes, namedBytes, appBytes, backgroundBytes, providerBytes, gapBytes].every(count) ||
      !namedBytes || namedBytes > flowBytes ||
      appBytes + gapBytes + backgroundBytes + providerBytes !== namedBytes) return null;
  const bucket = bytes => ({ bytes, share: bytes / namedBytes });
  return { apps: bucket(appBytes), shared: bucket(providerBytes),
    background: bucket(backgroundBytes), other: bucket(gapBytes) };
}

// Advisory only. Never change the release check or average rounded rates.
function applicationScopePct(groups) {
  if (!groups) return null;
  const eligible = groups.apps.bytes + groups.other.bytes;
  return eligible ? 100 * groups.apps.bytes / eligible : null;
}

function activity(row) {
  if (!pct(row.completeness) || !pct(row.collectorShare) || !count(row.errors) || !count(row.regressions) ||
      !(row.processingMs === null || count(row.processingMs))) throw new Error();
  return projection(row, ["completeness", "collectorShare", "processingMs", "errors", "regressions"]);
}

function volumeView(v, generatedAt) {
  if (v == null) return null;
  const keys = ["totalBytes", "retainedBytes", "namedBytes", "appBytes", "droppedBytes",
    "droppedGroups", "polls", "clipped"];
  if (!keys.every(k => count(v[k])) || !iso(v.last) || Date.parse(v.last) > Date.parse(generatedAt) + 30_000 ||
      Date.parse(v.last) <= Date.parse(generatedAt) - 86_400_000 || !v.polls || v.polls > 288 ||
      v.clipped > v.polls || v.droppedGroups < v.clipped || v.droppedBytes < v.droppedGroups ||
      Boolean(v.clipped) !== Boolean(v.droppedBytes) || v.appBytes > v.namedBytes ||
      v.namedBytes > v.retainedBytes || v.retainedBytes + v.droppedBytes !== v.totalBytes) return null;
  const ratio = (bytes, total) => total ? 100 * bytes / total : null;
  return { ...projection(v, [...keys, "last"]), detailPct: ratio(v.retainedBytes, v.totalBytes),
    domainPct: ratio(v.namedBytes, v.totalBytes), appPct: ratio(v.appBytes, v.namedBytes) };
}

function publicFields(r) {
  if (r.appTotalStatus !== undefined && !statuses.includes(r.appTotalStatus)) throw new Error();
  for (const field of metrics) {
    const t = r.trend[field];
    if ((t.direction !== undefined && !directions.includes(t.direction)) ||
        (t.firstSeen != null && !timestamp(t.firstSeen)) || (t.lastSeen != null && !timestamp(t.lastSeen))) throw new Error();
  }
  if (![...extraRates, "typedShare"].every(k => r.current[k] === undefined || pct(r.current[k]))) throw new Error();
  const alerts = (r.alerts ?? []).map(a => {
    if (!["processing", "integrity", "collector"].includes(a.field) || !["warning", "critical"].includes(a.severity) ||
        !timestamp(a.firstSeen) || !timestamp(a.lastSeen) || a.firstSeen > a.lastSeen) throw new Error();
    return projection(a, ["field", "severity", "firstSeen", "lastSeen"]);
  });
  const events = (r.events ?? []).map(e => {
    if (!count(e.time) || e.time > 8.64e15 || ![...states, "activation", "invalid", "worker", "io", "timeout",
      "snapshot", "catalog"].includes(e.kind) || (e.field !== undefined && !metrics.includes(e.field)) ||
      (e.changed !== undefined && (!Array.isArray(e.changed) || !e.changed.every(k => identifiers.includes(k)))) ||
      (e.activatedAt !== undefined && !timestamp(e.activatedAt)) ||
      (e.status !== undefined && !statuses.includes(e.status)) ||
      (e.confidence !== undefined && !["insufficient", "unavailable", "observed"].includes(e.confidence)) ||
      (e.rollback !== undefined && !revision(e.rollback)) ||
      (e.release !== undefined && !revision(e.release))) throw new Error();
    return projection(e, ["time", "kind", "release", "field", "changed", "activatedAt", "rollback", "status", "confidence"]);
  });
  const releases = (r.releases ?? []).map(row => {
    if (!revision(row.release) || !row.policies.every(revision) || !row.collectors.every(revision) ||
        !count(row.polls) || !metrics.every(k => pct(row[k]))) throw new Error();
    if ((row.flowBytes !== undefined && !count(row.flowBytes)) || (row.appTotal !== undefined && !pct(row.appTotal))) throw new Error();
    if (["coherent", "verified"].some(k => row[k] !== undefined && typeof row[k] !== "boolean")) throw new Error();
    return projection(row, ["release", ...metrics, "appTotal", "flowBytes", "polls", "policies", "collectors", "verified", "coherent"]);
  });
  return {
    ...projection(r, ["qualitySchemaVersion", "generatedAt", "observedAt", "polls", "reasons"]),
    versions: projection(r.versions, identifiers),
    volume: volumeView(r.volume, r.generatedAt),
    quality: projection(r.quality, ["integrity", "overall", ...metrics]),
    appTotalStatus: r.appTotalStatus ?? "unavailable",
    current: projection(r.current, [...metrics, ...extraRates, "udpShare", "typedShare"]),
    activity: r.activity ? activity(r.activity) : null,
    trend: Object.fromEntries(metrics.map(k => [k, projection(r.trend[k],
      ["state", "severity", "baseline", "drop", "shifted", "direction", "firstSeen", "lastSeen"])])),
    periods: r.periods.map(p => {
      if ((p.expected !== undefined && !count(p.expected)) || (p.completeness !== undefined && !pct(p.completeness)) ||
          !extraRates.every(k => p[k] === undefined || pct(p[k])) || (p.activity?.length ?? 0) > 365) throw new Error();
      const groups = namedTraffic(p);
      return {
        ...projection(p, ["days", "polls", "expected", "completeness", ...metrics, ...extraRates, ...counters]),
        namedTraffic: groups, applicationScopePct: applicationScopePct(groups),
        points: p.points.map(point => {
          if (!extraRates.every(k => point[k] === undefined || pct(point[k]))) throw new Error();
          return projection(point, ["at", "release", ...metrics, ...extraRates]);
        }),
        activity: (p.activity ?? []).map(row => {
          if (!iso(row.at)) throw new Error();
          return { at: row.at, ...activity(row) };
        }),
      };
    }),
    comparison: r.comparison && projection(r.comparison, ["before", "after", ...metrics]),
    events, releases, alerts,
  };
}

function read(base, file) {
  const fd = openSync(join(base, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024 ||
        (["release-quality.json", "native-hour.json"].includes(file) && (stat.mode & 0o077))) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

// Only the trusted control checkout can attest to the router's temporary
// overlays and restoration. A timer or a normal feed receipt cannot do that.
function nativeHour(base, now) {
  try {
    const { version, revision, first, checkedAt, outcome, verified, dnsPartial, tlsPartial } =
      read(base, "native-hour.json");
    const end = first + 3_600_000;
    if (version !== 1 || typeof revision !== "string" || !/^[0-9a-f]{7,12}$/.test(revision) ||
        !timestamp(first) || first % 300_000 !== 60_000 || !timestamp(checkedAt) ||
        checkedAt < first - 300_000 || checkedAt > now + 30_000 || now >= end + 86_400_000 ||
        !["open", "finished", "interrupted"].includes(outcome) ||
        ![verified, dnsPartial, tlsPartial].every(count) || verified > 12 ||
        (verified && first + verified * 300_000 > checkedAt) || dnsPartial > verified || tlsPartial > verified ||
        (outcome === "finished" && verified !== 12)) return;
    const phase = outcome !== "open" ? outcome : now < first ? "scheduled" :
      now >= end || now - checkedAt > 600_000 ? "pending" : "observing";
    return { revision, first, checkedAt, verified, dnsPartial, tlsPartial, phase };
  } catch {
    // Older releases and installations without an experiment have no marker.
    return;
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
          r.current.domains < 45 || r.current.applications < 80 || r.current.appTotal < 36 ||
          (r.appTotalStatus !== undefined && r.appTotalStatus !== "pass") || r.versions.release === "unknown" ||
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
    let failure = null, latest;
    try {
      latest = read(base, "latest.json");
      if (latest.generatedAt !== r.generatedAt) failure = "io";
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
      r.appTotalStatus = status;
    }
    const view = publicFields(r);
    const detail = latest?.intelligence, coverage = latest?.coverage;
    view.current.applicationScopePct = r.quality.integrity === "pass" && r.polls === 9 &&
      r.observedAt && r.observedAt === coverage?.lastSampleUtc &&
      r.polls === latest.polls && detail?.flowBytes === coverage.flowBytes &&
      detail?.namedBytes === coverage.destinations?.identifiedBytes &&
      detail?.appBytes === coverage.applications?.identifiedCatalogBytes
      ? applicationScopePct(namedTraffic(detail, detail?.catalogGaps ?? null)) : null;
    if (freshness === "delayed" || freshness === "stale") {
      const firstSeen = now - age + 600_000;
      view.alerts.push({ field: "freshness", severity: freshness === "stale" ? "critical" : "warning", firstSeen, lastSeen: now });
    }
    const hour = nativeHour(base, now);
    return { ...view, freshness, failure, ...(hour && { nativeHour: hour }) };
  } catch {
    return null;
  }
}

export function loadReleaseQuality(dataDir, now = Date.now()) {
  return readReleaseQuality(join(dataDir, "traffic-types"), now);
}
