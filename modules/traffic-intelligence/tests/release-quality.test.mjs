import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchTrafficOnce } from "../bin/traffic-watch.mjs";
import { assessRelease, emptyBytes, sumBytes } from "../lib/release-quality/criteria.mjs";
import { updateHistory, qualityView } from "../lib/release-quality/history.mjs";
import { releaseVersions } from "../lib/release-quality/versions.mjs";
import { loadReleaseQuality } from "../lib/accounting/traffic-types.mjs";

const minute = 60_000, day = 1440 * minute;
const now = Date.parse("2026-02-02T15:41:00.000Z");
const iso = n => new Date(n).toISOString();
const versions = releaseVersions("ca11000", "aaaaaaa");
const revisionB = { ...versions, release: "bbbbbbb" };
const cli = fileURLToPath(new URL("../bin/release-quality.mjs", import.meta.url));

function fixture(end = now, options = {}) {
  const { version = versions, count = 9, f = 10_000_000, h = 4_500_000, a = 3_600_000, reasons = [] } = options;
  const polls = Array.from({ length: count }, (_, i) => ({
    ...emptyBytes(), time: end - (count - 1 - i) * 5 * minute, facts: 4, flowBytes: f,
    namedBytes: h, appBytes: a, gapBytes: h - a, downloadBytes: f - 1, uploadBytes: 1, tcpBytes: f,
  }));
  const totals = sumBytes(polls);
  const receipts = polls.map(p => ({ ts: iso(p.time), facts: p.facts }));
  const result = { status: reasons.length ? "insufficient" : "pass", polls: count, reasons, coverage: {
    lastSampleUtc: count ? iso(end) : null, flowBytes: totals.flowBytes, dns: { namedBytes: 0 },
    applications: { identifiedCatalogBytes: totals.appBytes }, destinations: { identifiedBytes: totals.namedBytes },
  } };
  const assess = () => assessRelease(result, polls, receipts, version);
  const report = { ...result, generatedAt: iso(end), processedAt: iso(end), diagnosticOnly: true,
    intelligence: { release: assess() } };
  return { polls, receipts, assess, report };
}

test("all three release gates are independent at exact byte boundaries", () => {
  for (const [h, a, domains, applications, overall] of [
    [4_500_000, 3_600_000, "pass", "pass", "pass"],
    [4_499_999, 3_600_000, "below_minimum", "pass", "below_minimum"],
    [4_500_000, 3_599_999, "pass", "below_minimum", "below_minimum"],
    [1, 0, "below_minimum", "below_minimum", "below_minimum"],
    [0, 0, "below_minimum", "insufficient", "insufficient"],
  ]) {
    const { quality, current } = fixture(now, { h, a }).assess();
    assert.deepEqual(quality, { domains, applications, overall, integrity: "pass" });
    if (!h) assert.equal(current.applications, null);
  }
  assert.equal(fixture().assess().current.appTotal, 36);
  assert.equal(fixture(now, { reasons: ["low_volume"] }).assess().quality.integrity, "pass");
  for (const reason of ["poll_limit", "stale_or_future", "poll_gap", "low_volume"]) {
    assert.equal(fixture(now, { reasons: [reason] }).assess().quality.overall, "insufficient");
  }
  const empty = fixture(now, { count: 0, reasons: ["poll_gap", "low_volume"] }).assess();
  assert.equal(empty.current.domains, null);
  assert.equal(empty.quality.overall, "unavailable");
});

test("receipt identity, conservation, duplicates and ceilings cannot turn into a pass", () => {
  for (const change of [
    x => x.receipts.push(x.receipts[0]),
    x => x.receipts[0].facts++,
    x => x.receipts[0].ts = "untrusted",
    x => x.receipts[0].ts = x.receipts[1].ts,
    x => x.polls[0].time = x.polls[1].time,
    x => x.polls[1].downloadBytes++,
    x => x.polls[1].providerBytes++,
    x => x.polls[1].udpBytes++,
    x => { x.polls[1].gapBytes--; x.polls[1].namedBytes--; },
  ]) {
    const x = fixture();
    change(x);
    assert.equal(x.assess().quality.overall, "invalid", String(change));
    assert.deepEqual(x.assess().polls, []);
  }
  const partial = fixture();
  partial.receipts.pop();
  assert.equal(partial.assess().quality.overall, "unavailable");
  assert.equal(partial.assess().quality.domains, "pass");
  assert.equal(partial.assess().polls.filter(p => p.verified).length, 8);
  for (const limit of [1200, 2400]) {
    const x = fixture(now, { reasons: ["poll_limit"] });
    x.receipts[0].facts = x.polls[0].facts = limit;
    assert.equal(x.assess().polls[0].verified, false);
  }
  const unknown = releaseVersions("private-invalid-value", "invalid/revision");
  assert.equal(unknown.collector, "unknown");
  assert.equal(unknown.release, "unknown");
  assert.equal(fixture(now, { version: unknown }).assess().quality.overall, "unavailable");
  assert.match(unknown.nameEvidence, /^[0-9a-f]{12}$/);
});

function append(previous, time, options, clock = time) {
  const { report } = fixture(time, options);
  return updateHistory(previous, report, clock);
}

test("overlapping publications own slots once, preserve revision boundaries and weight by bytes", () => {
  const first = append(null, now);
  const second = append(first, now + 5 * minute);
  assert.equal(second.recent.length, 10);
  assert.equal(append(second, now + 5 * minute), second);
  assert.throws(() => append(second, now), /backwards/);
  const end = now + 10 * minute;
  const { report } = fixture(end, { f: 20_000_000, h: 20_000_000, a: 10_000_000, version: revisionB });
  const third = updateHistory(second, report, end);
  assert.equal(third.recent.length, 11);
  assert.equal(third.recent.filter(row => row.versions.release === "bbbbbbb").length, 1);
  assert.equal(third.windows.length, 2);
  const view = qualityView(third, report, end);
  assert.equal(view.periods[0].polls, 11);
  assert.equal(view.periods[0].domains, 100 * 65 / 120);
  assert.equal(view.periods[0].applications, 100 * 46 / 65);
  assert.equal(view.periods[1].points.length, 2);
  assert.equal(view.quality.overall, "insufficient");
  assert.deepEqual(view.reasons, ["warming_up"]);
  assert.deepEqual(view.comparison, { before: "aaaaaaa", after: "bbbbbbb", domains: 55, applications: -30 });
  assert.throws(() => qualityView(first, report, end), /Mismatched/);
  const corrected = append(second, end, { h: 8_000_000 });
  assert.equal(corrected.recent[0].namedBytes, 4_500_000);
  assert.equal(corrected.recent[2].namedBytes, 8_000_000);
  assert.equal(corrected.recent.length, 11);
  const changed = { ...revisionB, collector: "deadbee" };
  const other = fixture(end, { version: changed }).report;
  assert.equal(qualityView(updateHistory(second, other, end), other, end).comparison, null);
});

test("compact summaries expire on Moscow dates without losing the eighth day or replaying expired slots", () => {
  const end = Date.parse("2026-03-31T21:16:00.000Z");
  let s;
  for (const days of [91, 89, 29, 13, 6, 1, 0]) s = append(s, end - days * day);
  const view = qualityView(s, fixture(end).report, end);
  // Four polls on the boundary date, at 00:01, 00:06, 00:11 and 00:16.
  assert.deepEqual(view.periods.map(p => p.polls), [9, 22, 31, 40, 49]);
  assert.equal(view.periods[1].points.length, 4);
  assert.equal(s.recent.length, 27);
  assert.ok(s.days.every(p => p.time <= end - 7 * day));
  assert.equal(view.periods.at(-1).flowBytes, 490_000_000);
  const old = append(null, end - 9 * day, {}, end);
  assert.equal(old.recent.length, 0);
  assert.throws(() => append({ ...s, qualitySchemaVersion: 0 }, end + minute), /Invalid/);
  s.recent[0].flowBytes--;
  assert.throws(() => append(s, end + minute), /Invalid/);
});

test("a quiet night cannot teach a regression baseline and replays cannot confirm an alert", () => {
  let s;
  for (const d of [4, 3, 2, 1]) {
    s = append(s, now - d * day, d === 1 ? { reasons: ["low_volume"] } : {});
    s = append(s, now - d * day + 45 * minute);
  }
  const drop = { h: 2_500_000, a: 2_000_000 };
  s = append(s, now, drop);
  assert.equal(s.trend.domains.state, "provisional");
  assert.equal(s.trend.applications.state, "normal");
  s = append(s, now + 15 * minute, drop);
  assert.equal(s.trend.domains.state, "provisional");
  s = append(s, now + 45 * minute, drop);
  assert.equal(s.trend.domains.state, "confirmed");
  assert.equal(s.events.at(-1).kind, "confirmed");
  assert.equal(s.trend.domains.severity, "critical");
});

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "quality-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "traffic-types"), snapshots = join(dir, "in");
  mkdirSync(snapshots);
  const watch = (report, time = Date.now(), status = 0, revision) => watchTrafficOnce(snapshots, out, { now: time, revision, run() {
    if (report) writeFileSync(join(out, "latest.json"), JSON.stringify(report), { mode: 0o600 });
    return { status };
  } });
  const run = (...args) => spawnSync(process.execPath, [cli, "--dir", out, ...args], { encoding: "utf8", timeout: 5000 });
  return { dir, out, watch, run, path: join(out, "release-quality.json"), history: join(out, "release-history.json") };
}

test("a single private writer publishes the same result for CLI and GUI, recovering interrupted output", t => {
  const { dir, out, watch, run, path, history } = workspace(t);
  const time = Date.now() - 10_000;
  assert.equal(loadReleaseQuality(dir), null);
  assert.equal(run("status").status, 2);
  watch(fixture(time - 6_000_000).report, time - 6_000_000);
  watch(fixture(time - 3_000_000, { version: revisionB, h: 5_000_000, a: 4_000_000 }).report, time - 3_000_000);
  const latest = fixture(time, { version: revisionB, h: 5_000_000, a: 4_000_000 }).report;
  watch(latest);
  const model = loadReleaseQuality(dir);
  assert.equal(model.freshness, "fresh");
  assert.equal(model.quality.overall, "pass");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(history).mode & 0o777, 0o600);
  const stats = statSync(history);
  watch(null);
  assert.equal(statSync(history).ino, stats.ino);
  rmSync(path);
  watch(null);
  assert.equal(statSync(history).ino, stats.ino);
  assert.deepEqual(JSON.parse(run("status", "--json").stdout), model);
  assert.match(run("status", "--lang", "ru").stdout, /Целостность · норма/);
  assert.match(run("regressions").stdout, /activation/);
  for (const days of [1, 7, 14, 30, 90]) {
    const row = JSON.parse(run("history", "--days", String(days), "--json").stdout);
    assert.equal(row.polls, 27);
    assert.equal(row.domains, model.periods.find(p => p.days === days).domains);
  }
  assert.match(run("history", "--days", "7").stdout, /H\/F/);
  const args = ["compare", "--before", "aaaaaaa", "--after", "bbbbbbb"];
  assert.equal(JSON.parse(run(...args, "--json").stdout).domains, 5);
  assert.match(run(...args, "--lang", "ru").stdout, /Разные выборки/);
  for (const invalid of [["status", "--days", "7"], ["compare"], ["regressions", "--lang", "xx"], ["history", "--days", "8"]]) {
    assert.equal(run(...invalid).status, 2);
  }
  assert.equal(loadReleaseQuality(dir, time + 10 * minute).freshness, "fresh");
  assert.equal(loadReleaseQuality(dir, time + 11 * minute).quality.overall, "insufficient");
  assert.equal(loadReleaseQuality(dir, time + 46 * minute).quality.overall, "unavailable");
  assert.equal(loadReleaseQuality(dir, time - minute), null);
  watch(null, time, 1);
  assert.equal(loadReleaseQuality(dir).quality.overall, "invalid");
  assert.equal(run("status").status, 1);
  rmSync(join(out, "watch-state.json"));
  writeFileSync(join(out, "latest.json"), "{}");
  assert.equal(loadReleaseQuality(dir).freshness, "failed");
});

test("restarting on an old generation never qualifies the replacement worker", t => {
  const { dir, watch, path, history } = workspace(t);
  watch(fixture(now).report, now);
  const stamp = statSync(path).ino;
  watch(null, now + 5 * minute, 0, revisionB.release);
  assert.equal(statSync(path).ino, stamp);
  assert.equal(loadReleaseQuality(dir, now + 5 * minute).quality.overall, "unavailable");
  for (const [offset, expected] of [[15, "insufficient"], [45, "insufficient"], [50, "pass"]]) {
    const time = now + offset * minute;
    watch(fixture(time, { version: revisionB }).report, time, 0, revisionB.release);
    assert.equal(loadReleaseQuality(dir, time).quality.overall, expected);
  }
  assert.equal(JSON.parse(readFileSync(history)).recent.length, 19);
});

test("the public view refuses malformed data, symlinks, open permissions and injected fields", t => {
  const { dir, out, watch, path } = workspace(t);
  watch(fixture(now).report, now);
  const raw = readFileSync(path, "utf8");
  for (const change of [
    m => m.qualitySchemaVersion++, m => m.current.domains = 120, m => m.polls = -1,
    m => m.polls = 0, m => m.observedAt = null, m => m.current.applications = 79.9999,
    m => m.versions.release = "unsafe/data", m => m.quality.integrity = "unavailable",
    m => m.periods.pop(), m => m.trend.domains.state = "unexpected", m => m.periods[1].points = [{}],
    m => m.reasons = ["unsafe data"], m => m.comparison = {}, m => m.events[0].kind = "private",
    m => m.releases[0].collectors = ["/unsafe"],
  ]) {
    const model = JSON.parse(raw);
    change(model);
    writeFileSync(path, JSON.stringify(model));
    assert.equal(loadReleaseQuality(dir, now), null);
  }
  const extra = JSON.parse(raw);
  extra.private = extra.periods[0].internal = extra.current.detail = "private-marker";
  writeFileSync(path, JSON.stringify(extra));
  assert.doesNotMatch(JSON.stringify(loadReleaseQuality(dir, now)), /private-marker/);
  chmodSync(path, 0o644);
  assert.equal(loadReleaseQuality(dir, now), null);
  rmSync(path);
  symlinkSync(join(out, "latest.json"), path);
  assert.equal(loadReleaseQuality(dir, now), null);
});
