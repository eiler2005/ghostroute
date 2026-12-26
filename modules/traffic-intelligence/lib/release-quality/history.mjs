import { balanced, ratios, slot, sumBytes } from "./criteria.mjs";
import { advanceDrop } from "./regression.mjs";
import { compareReleases, releaseSummaries } from "./comparison.mjs";

const DAY = 86_400_000;
const day = time => Math.floor((time + 3 * 3_600_000) / DAY);
const iso = time => new Date(time).toISOString();
const byTime = (a, b) => a.time - b.time;
const metrics = ["domains", "applications"];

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

function period(days, rows) {
  const totals = aggregate(rows);
  const points = rows.slice(-365).map(row => {
    const { domains, applications } = ratios(row);
    return { at: iso(row.time), release: row.versions.release, domains, applications };
  });
  return { days, ...totals, ...ratios(totals), points };
}

function checkState(state) {
  if (state.qualitySchemaVersion !== 1 || !Number.isFinite(Date.parse(state.generatedAt)) ||
      state.recent.length > 2017 || state.days.length > 365 || state.windows.length > 672 ||
      [...state.recent, ...state.days].some(row => !balanced(row) || !Number.isSafeInteger(row.time))) {
    throw new Error("Invalid release history");
  }
}

// Keep one owner per five-minute slot. Replaying a rolling report after a
// deployment must not silently reclassify the preceding release's traffic.
export function updateHistory(previous, report, now, activatedAt) {
  const release = report.intelligence.release;
  const { generatedAt } = report, { versions, quality, polls } = release;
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
    if (!p.verified || p.time <= cutoff || p.time > time + 30_000 || !balanced(p)) continue;
    const key = slot(p.time), saved = slots.get(key);
    if (saved && (p.late || saved.time !== p.time || JSON.stringify(saved.versions) !== JSON.stringify(versions))) continue;
    slots.set(key, { ...p, versions });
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
  const sample = { start, end, ...release.current,
    policy: versions.qualityPolicy, eligible: ["pass", "below_minimum"].includes(quality.overall) &&
      now - end <= 600_000 && independent };
  const last = windows.at(-1);
  const trend = {};
  for (const field of metrics) {
    const prior = last?.policy === sample.policy ? previous?.trend[field] : undefined;
    trend[field] = advanceDrop(prior, sample, windows, field);
  }
  if (sample.eligible && last?.end !== sample.end) windows.push(sample);
  const events = (previous?.events ?? []).filter(r => day(r.time) > day(now) - 90);
  if (previous?.versions.release !== versions.release) events.push({ time, release: versions.release, kind: "activation" });
  for (const field of metrics) {
    if (trend[field].state !== previous?.trend[field].state && trend[field].state !== "normal" &&
        trend[field].state !== "insufficient") events.push({ time, field, kind: trend[field].state });
  }
  if (quality.integrity === "invalid") events.push({ time, kind: "invalid" });
  const result = { qualitySchemaVersion: 1, generatedAt, versions, since, independent, recent, days, windows: windows.slice(-672),
    events: events.slice(-672), trend };
  checkState(result);
  return result;
}

export function qualityView(state, report, now) {
  const { generatedAt, intelligence: { release } } = report;
  if (state.generatedAt !== generatedAt) throw new Error("Mismatched quality generation");
  const { versions, current } = release;
  const quality = { ...release.quality }, reasons = [...release.reasons];
  if (!state.independent && ["pass", "below_minimum"].includes(quality.overall)) {
    reasons.push("warming_up");
    quality.overall = "insufficient";
  }
  const rows = daily([...state.days, ...state.recent].sort(byTime)).sort(byTime);
  const releases = releaseSummaries(rows);
  const preceding = state.events.findLast(e => e.kind === "activation" && e.release !== versions.release);
  const comparison = compareReleases(releases, preceding?.release, versions.release);
  const periods = [period(1, state.recent.filter(row => row.time > now - DAY).slice(-288)),
    ...[7, 14, 30, 90].map(days => period(days, rows.filter(r => day(r.time) > day(now) - days)))];
  const observed = Date.parse(report.coverage.lastSampleUtc);
  return { qualitySchemaVersion: 1, generatedAt, observedAt: Number.isFinite(observed) ? iso(observed) : null,
    versions, quality, current, reasons, polls: report.polls, trend: state.trend, periods, releases, comparison,
    events: state.events, resources: { usbErrors: null, memoryAvailable: null, ioWait: null } };
}
