import { balanced, byteFields, ratios, slot, sumBytes } from "./criteria.mjs";
import { advanceDrop, processingSlow } from "./regression.mjs";
import { compareReleases, comparisonConfidence, releaseSummaries } from "./comparison.mjs";

const DAY = 86_400_000;
const day = time => Math.floor((time + 3 * 3_600_000) / DAY);
const iso = time => new Date(time).toISOString();
const byTime = (a, b) => a.time - b.time;
const metrics = ["domains", "applications"];
const components = ["release", "collector", "nameEvidence", "applicationCatalog", "classifier", "qualityPolicy"];

function safeVersions(input) {
  return Object.fromEntries(components.map(key => {
    const value = input?.[key];
    return [key, typeof value === "string" && /^[0-9a-f]{7,40}$/.test(value) ? value : "unknown"];
  }));
}

function aggregate(rows) {
  const totals = sumBytes(rows);
  if (!balanced(totals)) throw new Error("Unbalanced release history");
  return { ...totals, polls: rows.reduce((n, row) => n + (row.polls ?? 1), 0) };
}

function daily(rows) {
  const groups = Map.groupBy(rows, r => day(r.time) + "/" + JSON.stringify(r.versions));
  return [...groups.values()].map(group => {
    const { time, versions } = group.at(-1);
    return { time, versions, ...aggregate(group) };
  });
}

function period(days, rows, state, time) {
  const totals = aggregate(rows);
  const points = rows.slice(-365).map(row => {
    const { domains, applications, appTotal, unknownShare, infrastructureShare } = ratios(row);
    return { at: iso(row.time), release: row.versions.release, domains, applications, appTotal,
      unknownShare, infrastructureShare };
  });
  const today = day(time);
  const elapsed = Math.floor((time + 3 * 3_600_000 - today * DAY + 240_000) / 300_000);
  const expected = days === 1 ? 288 : 288 * (days - 1) + elapsed;
  const operations = days === 1 ? state.samples : state.dailyOps.filter(item => day(item.time) > today - days);
  const counts = new Map();
  if (days !== 1) for (const row of rows) counts.set(day(row.time), (counts.get(day(row.time)) ?? 0) + row.polls);
  const activity = operations.map(row => {
    const slots = day(row.time) === today ? elapsed : 288;
    const completeness = days === 1 ? row.completeness :
      slots ? Math.min(100, 100 * (counts.get(day(row.time)) ?? 0) / slots) : null;
    return { at: iso(row.time), completeness, processingMs: row.processingMs, collectorShare: row.collectorShare,
      errors: row.errors, regressions: row.regressions };
  });
  return { days, ...totals, ...ratios(totals), points, activity, expected,
    completeness: expected ? Math.min(100, 100 * totals.polls / expected) : null };
}

// Operational readings describe a generation. Never add overlapping collector windows.
function operationalHistory(previous, report, time, duration, events, slow) {
  const { collector, release } = report.intelligence;
  const valid = collector?.slots === 9 && [collector.complete, collector.skipped, collector.missing]
    .every(value => Number.isInteger(value) && value >= 0) &&
    collector.complete + collector.skipped + collector.missing === 9;
  const collectorShare = valid ? 100 * collector.complete / collector.slots : null;
  const processingMs = Number.isSafeInteger(duration) && duration >= 0 ? duration : null;
  const errors = Number(release.quality.integrity === "invalid");
  const regressions = events.filter(e => e.time === time && e.kind === "confirmed").length;
  const completeness = errors ? null : 100 * release.polls.filter(p => p.verified).length / 9;
  const sample = { time, processingMs, collectorShare, completeness, errors, regressions };
  const samples = [...(previous?.samples ?? []).filter(r => r.time > time - DAY), sample].slice(-288);
  const dailyOps = (previous?.dailyOps ?? []).filter(r => day(r.time) > day(time) - 90);
  const prior = dailyOps.at(-1);
  const same = prior && day(prior.time) === day(time) ? dailyOps.pop() : null;
  const combine = (a, b, fn) => a == null || b == null ? a ?? b : fn(a, b);
  dailyOps.push({ time, errors: (same?.errors ?? 0) + errors, regressions: (same?.regressions ?? 0) + regressions,
    processingMs: combine(same?.processingMs, processingMs, Math.max),
    collectorShare: combine(same?.collectorShare, collectorShare, Math.min) });
  const alerts = [];
  function track(field, severity) {
    const active = previous?.alerts?.find(alert => alert.field === field);
    if (severity === undefined && active) alerts.push(active);
    else if (severity) alerts.push({ field, severity, firstSeen: active?.firstSeen ?? time, lastSeen: time });
  }
  track("processing", processingMs === null ? undefined : processingMs > 45_000 ? "critical" :
    slow && previous?.slow ? "warning" : null);
  track("collector", !valid ? undefined : collector.skipped >= 2 ? "critical" : collectorShare < 100 ? "warning" : null);
  track("integrity", errors ? "critical" : release.quality.integrity === "pass" ? null : "warning");
  return { samples, dailyOps, alerts, slow };
}

// Keep the bounded tail ledger separate from verified history, regression
// windows and release comparisons. Each slot belongs to exactly one ledger.
function keepClipped(previous, addition, recent, now) {
  const full = new Set(recent.map(p => slot(p.time)));
  const rows = new Map();
  for (const p of addition ? [...previous, addition] : previous) {
    if (![p.time, p.flowBytes, p.namedBytes, p.appBytes, p.droppedBytes, p.droppedGroups]
      .every(v => Number.isSafeInteger(v) && v >= 0) || p.appBytes > p.namedBytes || p.namedBytes > p.flowBytes ||
      !p.droppedGroups || p.droppedGroups > p.droppedBytes || p.time > now + 30_000) throw new Error("Invalid volume");
    if (p.time <= now - DAY) continue;
    const id = slot(p.time), saved = rows.get(id);
    if (full.has(id) || (saved && ["time", "flowBytes", "droppedBytes", "droppedGroups"].some(k => saved[k] !== p[k])))
      throw new Error("Conflicting volume slot");
    if (!saved) rows.set(id, p);
  }
  return [...rows.values()].sort(byTime).slice(-288);
}

function observedVolume(state, now) {
  const rows = [...state.recent.filter(p => p.verified === true), ...(state.clipped ?? [])]
    .filter(p => p.time > now - DAY).sort(byTime).slice(-288);
  if (!rows.length) return null;
  const sum = key => rows.reduce((acc, p) => acc + (p[key] ?? 0), 0);
  const retainedBytes = sum("flowBytes"), droppedBytes = sum("droppedBytes");
  const totalBytes = retainedBytes + droppedBytes, droppedGroups = sum("droppedGroups");
  if (![totalBytes, droppedGroups].every(Number.isSafeInteger)) throw new Error("Volume overflow");
  return { polls: rows.length, clipped: rows.filter(p => p.droppedGroups).length, last: iso(rows.at(-1).time),
    retainedBytes, droppedBytes, totalBytes, droppedGroups, namedBytes: sum("namedBytes"), appBytes: sum("appBytes") };
}

function checkState(state) {
  if (state.qualitySchemaVersion !== 1 || !Number.isFinite(Date.parse(state.generatedAt)) ||
      state.recent.length > 2017 || state.days.length > 365 || state.windows.length > 2017 ||
      [...state.recent, ...state.days].some(row => !balanced(row) || !Number.isSafeInteger(row.time))) {
    throw new Error("Invalid release history");
  }
}

// Keep one owner per five-minute slot. Replaying a rolling report after a
// deployment must not silently reclassify the preceding release's traffic.
export function updateHistory(previous, report, now, activatedAt, processingMs = null) {
  const release = report.intelligence.release;
  const { generatedAt } = report, { quality, polls } = release;
  const versions = safeVersions(release.versions);
  if (previous) {
    checkState(previous);
    if (previous.generatedAt > generatedAt) throw new Error("Release clock moved backwards");
    if (previous.generatedAt === generatedAt) return previous;
  }
  const time = Date.parse(generatedAt), cutoff = now - 7 * DAY;
  const same = previous && JSON.stringify(previous.versions) === JSON.stringify(versions);
  const activation = previous?.versions.release === versions.release ? time : activatedAt ?? time;
  const since = same ? Math.max(previous.since, activatedAt ?? 0) : previous ? activation : activatedAt ?? 0;
  const slots = new Map((previous?.recent ?? []).map(row => [slot(row.time), row]));
  for (const p of [...(release.late ?? []), ...polls]) {
    if (p.verified !== true || p.time <= cutoff || p.time > time + 30_000 || !balanced(p)) continue;
    const key = slot(p.time), saved = slots.get(key);
    if (!Number.isSafeInteger(p.facts) || p.facts <= 0 || p.facts >= 2400 || p.facts === 1200) continue;
    const receipt = { facts: p.facts, verified: true, ...(p.late === true ? { late: true } : {}) };
    // A previous writer dropped the two receipt fields. Recover only from
    // an exact verified replay. Keep the original version and every byte.
    if (saved && saved.verified === undefined && saved.facts === undefined &&
        saved.time === p.time && byteFields.every(k => saved[k] === p[k])) {
      slots.set(key, { ...saved, ...receipt });
      continue;
    }
    if (saved && (p.late || saved.time !== p.time || JSON.stringify(saved.versions) !== JSON.stringify(versions))) continue;
    slots.set(key, { time: p.time, versions, ...receipt, ...Object.fromEntries(byteFields.map(k => [k, p[k]])) });
  }
  const sorted = [...slots.values()].sort(byTime);
  const recent = sorted.filter(r => r.time > cutoff);
  const expired = sorted.filter(r => r.time <= cutoff);
  const days = daily([...(previous?.days ?? []), ...expired]
    .filter(r => day(r.time) > day(now) - 90).sort(byTime));
  const windows = (previous?.windows ?? []).filter(r => r.end >= cutoff);
  const end = polls.at(-1)?.time ?? time;
  const start = (polls[0]?.time ?? time) - 300_000;
  const independent = start >= since && polls.every(p => JSON.stringify(slots.get(slot(p.time))?.versions) === JSON.stringify(versions));
  const sample = { start, end, processingMs, ...ratios(sumBytes(polls)),
    policy: versions.qualityPolicy, collector: versions.collector,
    eligible: ["pass", "below_minimum"].includes(quality.overall) &&
      now - end <= 600_000 && independent && !Object.values(versions).includes("unknown") };
  const last = windows.at(-1);
  const trend = {};
  for (const field of metrics) {
    const prior = last?.policy === sample.policy && last.collector === sample.collector ? previous?.trend[field] : undefined;
    trend[field] = advanceDrop(prior, sample, windows, field);
  }
  if (sample.eligible && last?.end !== sample.end) windows.push(sample);
  const events = (previous?.events ?? []).filter(r => day(r.time) > day(now) - 90);
  if (previous?.versions.release !== versions.release) {
    const changed = previous ? Object.keys(versions).filter(k => k !== "release" && previous.versions[k] !== versions[k]) : [];
    events.push({ time, release: versions.release, kind: "activation", changed, rollback: previous?.versions.release,
      activatedAt: activatedAt && activatedAt <= time ? activatedAt : undefined });
  }
  const activationIndex = events.findLastIndex(e => e.kind === "activation" && e.release === versions.release);
  if (activationIndex >= 0) {
    const event = events[activationIndex];
    const status = !sample.eligible && ["pass", "below_minimum"].includes(quality.overall) ? "insufficient" : quality.overall;
    events[activationIndex] = { ...event, status, verified: sample.eligible || event.verified === true };
  }
  if (previous && previous.versions.applicationCatalog !== versions.applicationCatalog) events.push({ time, kind: "catalog" });
  for (const field of metrics) {
    if (trend[field].state !== previous?.trend[field].state && trend[field].state !== "normal" &&
        trend[field].state !== "insufficient") events.push({ time, field, kind: trend[field].state });
  }
  if (quality.integrity === "invalid" && previous?.integrity !== "invalid") events.push({ time, kind: "invalid" });
  const ops = operationalHistory(previous, report, time, processingMs, events, processingSlow(sample, windows));
  const clipped = keepClipped(previous?.clipped ?? [], release.clipped, recent, now);
  const result = { qualitySchemaVersion: 1, generatedAt, versions, since, independent, recent, days, clipped, windows: windows.slice(-2017),
    events: events.slice(-672), trend, integrity: quality.integrity, ...ops };
  checkState(result);
  return result;
}

export function qualityView(state, report, now) {
  const { generatedAt, intelligence: { release } } = report;
  if (state.generatedAt !== generatedAt) throw new Error("Mismatched quality generation");
  const { versions } = state;
  const { current } = release;
  const quality = { ...release.quality }, reasons = [...release.reasons];
  if (Object.values(versions).includes("unknown") && ["pass", "below_minimum"].includes(quality.overall)) {
    reasons.push("unknown_revision");
    quality.overall = "unavailable";
  }
  if (!state.independent && ["pass", "below_minimum"].includes(quality.overall)) {
    reasons.push("warming_up");
    quality.overall = "insufficient";
  }
  const rows = daily([...state.days, ...state.recent].sort(byTime)).sort(byTime);
  const releases = releaseSummaries(rows, state.events);
  const preceding = state.events.findLast(e => e.kind === "activation" && e.release !== versions.release);
  const comparison = compareReleases(releases, preceding?.release, versions.release);
  const events = state.events.map(event => event.kind === "activation" ? {
    ...event, confidence: comparisonConfidence(releases, event.rollback, event.release),
  } : event);
  const operations = { samples: state.samples ?? [], dailyOps: state.dailyOps ?? [] };
  const periods = [period(1, state.recent.filter(row => row.time > now - DAY).slice(-288), operations, now),
    ...[7, 14, 30, 90].map(days => period(days, rows.filter(r => day(r.time) > day(now) - days), operations, now))];
  const observed = Date.parse(report.coverage.lastSampleUtc);
  return { qualitySchemaVersion: 1, generatedAt, observedAt: Number.isFinite(observed) ? iso(observed) : null,
    versions, quality, appTotalStatus: release.appTotalStatus, current, reasons, polls: report.polls,
    volume: observedVolume(state, now),
    activity: state.samples?.at(-1), alerts: state.alerts ?? [], trend: state.trend, periods, releases, comparison,
    events, resources: { usbErrors: null, memoryAvailable: null, ioWait: null } };
}
