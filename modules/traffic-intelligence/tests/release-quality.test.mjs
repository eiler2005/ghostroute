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

function clipped(end = now, droppedBytes = 5000) {
  const item = fixture(end, { reasons: ["poll_limit"] });
  item.polls.at(-1).facts = 2400;
  item.receipts.pop();
  item.report.intelligence.release = assessRelease(item.report, item.polls, item.receipts, versions,
    { ts: iso(end), facts: 2400, retainedBytes: 10_000_000, droppedGroups: 12, droppedBytes });
  return item.report;
}

test("observed bytes include the tail exactly once without passing or changing verified coverage", () => {
  const report = clipped();
  // Independent device counters and proxy totals must not fill a sample gap.
  report.clients = [{ totalBytes: 240_000_000 }];
  report.wanBytes = 500_000_000;
  const state = updateHistory(null, report, now);
  const model = qualityView(state, report, now);
  assert.equal(model.volume.totalBytes, 90_005_000);
  assert.equal(model.volume.droppedBytes, 5000);
  assert.equal(model.volume.polls, 9);
  assert.equal(model.volume.clipped, 1);
  assert.equal(model.volume.namedBytes, 40_500_000);
  assert.equal(model.volume.appBytes, 32_400_000);
  assert.equal(model.periods[0].flowBytes, 80_000_000);
  assert.equal(model.periods[0].polls, 8);
  assert.equal(model.quality.overall, "unavailable");
  assert.equal(model.quality.domains, "insufficient");
  assert.equal(state.recent.length, 8);
  assert.equal(updateHistory(state, report, now), state);
  const next = now + 5 * minute, again = clipped(next);
  const earlier = again.intelligence.release.polls.at(-2);
  earlier.verified = false;
  earlier.facts = 2400;
  const saved = updateHistory(state, again, next);
  assert.equal(qualityView(saved, again, next).volume.totalBytes, 100_010_000);
  const future = fixture(next + day).report;
  const expired = updateHistory(saved, future, next + day);
  assert.equal(qualityView(expired, future, next + day).volume.clipped, 0);
});

test("inconsistent, stale, coincident or unbounded tails cannot enter history", () => {
  for (const patch of [{ droppedGroups: 0 }, { droppedBytes: 0 }, { droppedBytes: Number.MAX_SAFE_INTEGER },
    { retainedBytes: 7 }, { ts: iso(now - 300000) }, { facts: 2399 }, { droppedGroups: 5001 }]) {
    const { report, polls, receipts } = fixture(now, { reasons: ["poll_limit"] });
    polls.at(-1).facts = 2400;
    receipts.pop();
    const tail = { ts: iso(now), facts: 2400, retainedBytes: 10_000_000,
      droppedGroups: 12, droppedBytes: 5000, ...patch };
    assert.throws(() => assessRelease(report, polls, receipts, versions, tail));
  }
  const { report, polls, receipts } = fixture();
  assert.throws(() => assessRelease(report, polls, receipts, versions,
    { ts: iso(now), facts: 2400, retainedBytes: 10_000_000, droppedGroups: 12, droppedBytes: 5000 }));
  const state = updateHistory(null, clipped(), now);
  // A later verified replay must not take ownership of the same capped slot.
  const overlapping = fixture(now + 5 * minute).report;
  assert.throws(() => updateHistory(state, overlapping, now + 5 * minute));
  const conflict = clipped(now, 6000);
  conflict.generatedAt = iso(now + 1000);
  assert.throws(() => updateHistory(state, conflict, now + 1000));
});

test("an overlapping receipt restores missing metadata only with identical counts and timestamp", () => {
  const state = updateHistory(null, fixture().report, now);
  for (const p of state.recent) { delete p.verified; delete p.facts; }
  const next = now + 5 * minute;
  const report = fixture(next, { version: revisionB }).report;
  report.intelligence.release.polls[0].udpBytes++;
  report.intelligence.release.polls[0].tcpBytes--;
  report.intelligence.release.polls[1].verified = false;
  const saved = updateHistory(state, report, next);
  assert.deepEqual(saved.recent.slice(0, 3), state.recent.slice(0, 3));
  for (const p of saved.recent.slice(3, -1)) {
    assert.equal(p.verified, true);
    assert.equal(p.facts, 4);
    assert.deepEqual(p.versions, versions);
  }
  assert.equal(saved.recent.length, 10);
  assert.deepEqual(saved.recent.at(-1).versions, revisionB);
});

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

test("application share of all bytes and type conservation use their own denominators", () => {
  const x = fixture();
  const types = { typedBytes: 27_000_000, tentativeBytes: 3_000_000, unknownBytes: 60_000_000 };
  x.report.coverage.trafficTypes = types;
  assert.equal(x.assess().current.typedShare, 30);
  assert.equal(x.assess().appTotalStatus, "pass");
  assert.equal(fixture(now, { a: 3_599_999 }).assess().appTotalStatus, "below_minimum");
  assert.equal(fixture(now, { count: 0 }).assess().current.appTotal, null);
  assert.equal(fixture().assess().current.typedShare, null);
  types.unknownBytes++;
  assert.equal(x.assess().quality.overall, "invalid");
  types.unknownBytes = -1;
  assert.equal(x.assess().quality.integrity, "invalid");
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
  assert.equal(view.events.at(-1).confidence, "insufficient");
  assert.equal(view.events.at(-1).status, "insufficient");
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

test("private history stores only numeric counters and known versions, and rejects mixed revision comparisons", () => {
  const x = fixture().report;
  x.intelligence.release.polls[0].identity = "private-marker";
  x.intelligence.release.current.name = "private-marker";
  x.intelligence.release.versions = { ...versions, hidden: "private-marker" };
  const initial = updateHistory(null, x, now);
  assert.doesNotMatch(JSON.stringify(initial), /private-marker/);
  const updated = append(initial, now + 5 * minute, { version: { ...versions, classifier: "eeeeeee" } });
  const end = now + 55 * minute;
  const { report } = fixture(end, { version: revisionB });
  const view = qualityView(updateHistory(updated, report, end), report, end);
  assert.equal(view.comparison, null);
  assert.equal(view.events.at(-1).confidence, "unavailable");
  assert.equal(view.events.at(-1).status, "insufficient");
  const unknown = fixture(now, { version: { ...versions, qualityPolicy: "private-marker" } }).report;
  const state = updateHistory(null, unknown, now);
  assert.equal(qualityView(state, unknown, now).quality.overall, "unavailable");
  assert.doesNotMatch(JSON.stringify(state), /private-marker/);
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

test("generation diagnostics stay separate from poll bytes, preserve missing readings and mark catalog changes", () => {
  const first = fixture().report;
  first.intelligence.collector = { slots: 9, complete: 6, skipped: 2, missing: 1 };
  const initial = updateHistory(null, first, now, undefined, 1200);
  assert.equal(updateHistory(initial, first, now, undefined, 0), initial);
  const end = now + 5 * minute;
  const second = fixture(end, { version: { ...revisionB, applicationCatalog: "deadbee" } }).report;
  const next = updateHistory(initial, second, end, end - 1000, 3400);
  const view = qualityView(next, second, end);
  assert.equal(view.activity.collectorShare, null);
  assert.equal(view.activity.processingMs, 3400);
  assert.equal(view.periods[0].activity.length, 2);
  assert.equal(view.periods[0].expected, 288);
  assert.equal(view.periods[0].completeness, 1000 / 288);
  const [daily] = view.periods[1].activity;
  assert.equal(daily.collectorShare, 600 / 9);
  assert.equal(daily.processingMs, 3400);
  assert.equal(view.periods[0].points.at(-1).unknownShare, 55);
  assert.equal(view.periods[0].points.at(-1).appTotal, 36);
  assert.equal(view.events.at(-1).kind, "catalog");
  assert.deepEqual(view.events.at(-2).changed, ["applicationCatalog"]);
  assert.equal(view.events.at(-2).rollback, versions.release);
  assert.equal(view.events.at(-2).activatedAt, end - 1000);
  assert.equal(view.releases[0].flowBytes, 90_000_000);
});

test("operational warnings have one lifetime and disappear only with a healthy reading", () => {
  let state;
  function observe(offset, duration, skipped) {
    const time = now + offset * minute;
    const { report } = fixture(time);
    report.intelligence.collector = skipped == null ? null : { slots: 9, complete: 9 - skipped, skipped, missing: 0 };
    state = updateHistory(state, report, time, undefined, duration);
    return state.alerts;
  }
  for (const days of [3, 2, 1]) observe(-1440 * days, 1000, 0);
  assert.deepEqual(observe(0, 2001, 1).map(a => a.field), ["collector"]);
  assert.deepEqual(observe(5, 2001, 2).map(a => a.severity), ["warning", "critical"]);
  assert.equal(state.alerts[1].firstSeen, now);
  assert.equal(state.alerts[1].lastSeen, now + 5 * minute);
  assert.equal(observe(10, 45001, null)[0].severity, "critical");
  assert.equal(state.alerts[1].lastSeen, now + 5 * minute);
  assert.equal(observe(15, 45000, 0)[0].severity, "warning");
  assert.deepEqual(observe(20, 1000, 0), []);
});

test("a full five-minute week and ninety compact dates fit the publication budgets", t => {
  const full = { ...versions, release: "a".repeat(40), collector: "c".repeat(40) };
  let state;
  const load = (time, i) => {
    const { report } = fixture(time, { version: full, h: 4_510_013, a: 3_654_321 });
    report.intelligence.collector = { slots: 9, complete: 8, skipped: 0, missing: 1 };
    state = updateHistory(state, report, time, undefined, 2300 + i);
    return report;
  };
  for (let d = 92; d > 7; d--) load(now - d * day, d);
  for (let i = 2020; i > 0; i--) load(now - i * 5 * minute, i);
  const last = load(now, 0);
  assert.equal(state.recent.length, 2016);
  assert.equal(state.samples.length, 288);
  assert.equal(state.dailyOps.length, 90);
  assert.equal(state.windows.length, 2017); // Include the boundary at exactly seven days for the next median.
  const view = qualityView(state, last, now);
  assert.equal(view.periods[0].polls, 288);
  assert.equal(view.periods[1].completeness, 100);
  assert.equal(view.periods.at(-1).points.length, 90);
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  t.diagnostic(`history ${bytes(state)} B, view ${bytes(view)} B`);
  assert.ok(bytes(state) < 6 * 1024 * 1024);
  assert.ok(bytes(view) < 512 * 1024);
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

test("GUI and CLI keep volume apart from verified rates, even after an incomplete publication", t => {
  const { dir, path, watch, run } = workspace(t);
  const end = Date.now() - 15000;
  watch(clipped(end), end);
  const model = loadReleaseQuality(dir, end);
  assert.equal(model.volume.domainPct, 100 * 40_500_000 / 90_005_000);
  assert.equal(model.volume.appPct, 80);
  assert.equal(model.volume.detailPct, 100 * 90_000_000 / 90_005_000);
  assert.equal(model.current.domains, 45);
  assert.deepEqual(JSON.parse(run("status", "--json").stdout).volume, model.volume);
  assert.match(run("status", "--lang", "ru").stdout, /9\/288.*90005000 B.*5000 B/);
  const original = JSON.parse(readFileSync(path));
  for (const patch of [{ polls: 289 }, { clipped: 0 }, { appBytes: 44_000_000 }, { totalBytes: 1 },
    { last: iso(end + minute) }, { droppedBytes: -1 }, { droppedGroups: 0 }]) {
    writeFileSync(path, JSON.stringify({ ...original, volume: { ...original.volume, ...patch } }));
    assert.equal(loadReleaseQuality(dir, end).volume, null);
  }
  original.volume.extra = "private";
  writeFileSync(path, JSON.stringify(original));
  assert.equal(loadReleaseQuality(dir, end).volume.extra, undefined);
});

test("the optional primary hour is bounded, advisory and identical for the GUI and CLI", t => {
  const { dir, out, watch, run } = workspace(t);
  const time = Date.now() - 10_000;
  watch(fixture(time).report, time);
  const before = loadReleaseQuality(dir, time);
  const path = join(out, "native-hour.json");
  const first = Math.floor((time - minute) / 300_000) * 300_000 + minute - 15 * minute;
  const row = { version: 1, revision: "abcdef12", first, checkedAt: time,
    outcome: "open", verified: 2, dnsPartial: 1, tlsPartial: 0 };
  const publish = patch => writeFileSync(path, JSON.stringify({ ...row, ...patch }), { mode: 0o600 });
  const hour = (at = time) => loadReleaseQuality(dir, at).nativeHour;
  assert.equal(before.nativeHour, undefined);
  publish({ extra: "private" });
  assert.equal(hour().phase, "observing");
  assert.equal(hour().extra, undefined);
  assert.deepEqual(JSON.parse(run("status", "--json").stdout).nativeHour, hour());
  assert.match(run("status", "--lang", "ru").stdout, /DNS \+ TLS.*2\/12/);
  assert.equal(hour(time + 11 * minute).phase, "pending");
  assert.equal(hour(first + 60 * minute).phase, "pending");
  assert.equal(hour(first + 25 * 60 * minute), undefined);
  publish({ first: first + 20 * minute, verified: 0, dnsPartial: 0 });
  assert.equal(hour().phase, "scheduled");
  publish({ outcome: "interrupted" });
  assert.equal(hour().phase, "interrupted");
  publish({ outcome: "finished", verified: 12, checkedAt: first + 61 * minute });
  assert.equal(hour(first + 62 * minute).phase, "finished");
  for (const patch of [{ outcome: "finished" }, { outcome: "other" }, { revision: "private" },
    { verified: 4 }, { verified: 13 }, { tlsPartial: 3 }, { first: first + 1 }, { version: 2 },
    { checkedAt: time + minute }, { checkedAt: first - 6 * minute }, { dnsPartial: -1 }]) {
    publish(patch);
    assert.deepEqual(loadReleaseQuality(dir, time), before);
  }
  writeFileSync(path, "{");
  assert.deepEqual(loadReleaseQuality(dir, time), before);
  publish({});
  chmodSync(path, 0o644);
  assert.deepEqual(loadReleaseQuality(dir, time), before);
  rmSync(path);
  symlinkSync("release-quality.json", path);
  assert.deepEqual(loadReleaseQuality(dir, time), before);
});

test("standalone reader only sees read-only inputs from its active analyzer", t => {
  const { dir, out } = workspace(t);
  const revision = "a".repeat(40);
  const script = readFileSync(new URL("../vps/quality-reader.sh", import.meta.url), "utf8")
    .replace("/opt/ghostroute-traffic-intelligence", JSON.stringify(dir))
    .replace("/opt/ghostroute-console/data/traffic-types", JSON.stringify(out));
  const runner = join(dir, "run");
  writeFileSync(runner, script);
  writeFileSync(join(dir, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  writeFileSync(join(dir, "source"), revision);
  writeFileSync(join(dir, "active"), revision);
  const run = () => spawnSync("sh", [runner, "history", "--days", "1"], {
    encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin" }, timeout: 5000,
  });
  assert.notEqual(run().status, 0);
  mkdirSync(out);
  const result = run();
  assert.equal(result.status, 0);
  const args = result.stdout.trim().split("\n");
  assert.deepEqual(args.slice(-5), ["ghostroute-traffic-intelligence:" + revision,
    "bin/release-quality.mjs", "history", "--days", "1"]);
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(args.includes("--read-only"));
  const mounts = args.filter(arg => arg.startsWith("type=bind,"));
  assert.equal(mounts.length, 3);
  assert.ok(mounts.every(arg => arg.endsWith(",readonly")));
  writeFileSync(join(dir, "active"), "b".repeat(40));
  assert.notEqual(run().status, 0);
  writeFileSync(join(dir, "source"), "z".repeat(40));
  writeFileSync(join(dir, "active"), "z".repeat(40));
  assert.notEqual(run().status, 0);
});

test("app coverage excluding background and shared networks is byte weighted and advisory", t => {
  const { dir, watch, run, path, out } = workspace(t);
  const time = Date.now() - 10_000;
  const make = (stamp, app, gap, background, shared) => {
    const h = app + gap + background + shared;
    const f = fixture(stamp, { h, a: app });
    for (const p of f.polls) Object.assign(p, { backgroundBytes: background, providerBytes: shared, gapBytes: gap });
    f.report.intelligence = { release: f.assess(), ...sumBytes(f.polls),
      catalogGaps: { backgroundBytes: background * 9, providerBytes: shared * 9, gapBytes: gap * 9 } };
    return f.report;
  };
  watch(make(time - 3_000_000, 0, 1_000_000, 500_000, 500_000), time - 3_000_000);
  const r = make(time, 4_000_000, 0, 2_000_000, 2_000_000);
  watch(r, time);
  const model = loadReleaseQuality(dir, time);
  assert.equal(model.current.applicationScopePct, 100);
  assert.equal(model.current.applications, 50);
  assert.equal(model.quality.applications, "below_minimum");
  assert.equal(model.current.appTotal, 40);
  assert.equal(model.periods[0].applicationScopePct, 80);
  // Both observations contribute their bytes, independent of the current window.
  assert.deepEqual(model.periods.map(p => p.days), [1, 7, 14, 30, 90]);
  for (const p of model.periods) {
    assert.deepEqual(p.namedTraffic, {
      apps: { bytes: 36_000_000, share: 0.4 }, shared: { bytes: 22_500_000, share: 0.25 },
      background: { bytes: 22_500_000, share: 0.25 }, other: { bytes: 9_000_000, share: 0.1 },
    });
  }
  assert.equal(JSON.parse(run("history", "--days", "1", "--json").stdout).applicationScopePct, 80);
  assert.match(run("status").stdout, /Excluding background and shared infrastructure · 100%/);
  assert.equal(loadReleaseQuality(dir, time + 11 * minute).current.applicationScopePct, null);
  const damaged = JSON.parse(readFileSync(path));
  damaged.periods[0].gapBytes++;
  writeFileSync(path, JSON.stringify(damaged));
  assert.equal(loadReleaseQuality(dir, time).periods[0].applicationScopePct, null);
  const damagedModel = loadReleaseQuality(dir, time);
  assert.equal(damagedModel.periods[0].namedTraffic, null);
  assert.equal(damagedModel.periods[1].namedTraffic.apps.bytes, 36_000_000);
  const original = damaged.periods[1];
  for (const changes of [
    { backgroundBytes: undefined }, { namedBytes: undefined }, { flowBytes: 1 },
    { namedBytes: 0, appBytes: 0, gapBytes: 0, backgroundBytes: 0, providerBytes: 0 },
  ]) {
    damaged.periods[0] = { ...original, days: 1, ...changes };
    writeFileSync(path, JSON.stringify(damaged));
    assert.equal(loadReleaseQuality(dir, time).periods[0].namedTraffic, null);
  }
  r.intelligence.catalogGaps.gapBytes++;
  writeFileSync(join(out, "latest.json"), JSON.stringify(r));
  assert.equal(loadReleaseQuality(dir, time).current.applicationScopePct, null);
  watch(make(time + 300_000, 0, 0, 1_000_000, 1_000_000), time + 300_000);
  assert.equal(loadReleaseQuality(dir, time + 300_000).current.applicationScopePct, null);
  // Eight conflicting replays are quarantined. Only one original app poll survives.
  assert.equal(loadReleaseQuality(dir, time + 300_000).periods[0].namedTraffic.apps.bytes, 4_000_000);
});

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
  const comparison = JSON.parse(run(...args, "--json").stdout);
  assert.equal(comparison.domains, 5);
  assert.equal(comparison.confidence, "observed");
  assert.equal(comparison.samples.length, 2);
  assert.equal(model.events.at(-1).confidence, "observed");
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

test("the public alert list exposes only bounded metadata, follows freshness and closes on recovery", t => {
  const { dir, path, watch, run } = workspace(t);
  const time = Date.now() - minute;
  const report = fixture(time).report;
  report.intelligence.collector = { slots: 9, complete: 7, skipped: 2, missing: 0 };
  watch(report, time);
  assert.deepEqual(loadReleaseQuality(dir, time).alerts, [
    { field: "collector", severity: "critical", firstSeen: time, lastSeen: time },
  ]);
  assert.equal(run("regressions", "--lang", "ru").status, 1);
  assert.match(run("regressions", "--lang", "ru").stdout, /сборщик · критично/);
  const late = loadReleaseQuality(dir, time + 11 * minute);
  assert.equal(late.alerts.at(-1).severity, "warning");
  const stale = loadReleaseQuality(dir, time + 46 * minute);
  assert.equal(stale.alerts.at(-1).severity, "critical");
  assert.equal(stale.appTotalStatus, "unavailable");
  const raw = JSON.parse(readFileSync(path));
  raw.alerts[0].private = "private-marker";
  writeFileSync(path, JSON.stringify(raw));
  assert.doesNotMatch(JSON.stringify(loadReleaseQuality(dir, time)), /private-marker/);
  raw.alerts[0].field = "private-marker";
  writeFileSync(path, JSON.stringify(raw));
  assert.equal(loadReleaseQuality(dir, time), null);
  const healthy = fixture(time + 5 * minute).report;
  healthy.intelligence.collector = { slots: 9, complete: 9, skipped: 0, missing: 0 };
  watch(healthy, time + 5 * minute);
  assert.deepEqual(loadReleaseQuality(dir, time + 5 * minute).alerts, []);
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
    m => m.releases[0].collectors = ["/unsafe"], m => m.current.typedShare = -1,
    m => m.activity.processingMs = -1, m => m.periods[0].activity[0].collectorShare = 101,
    m => m.events[0].changed = ["injected"], m => m.events[0].rollback = "unsafe/data",
    m => m.events[0].confidence = "certain", m => m.events[0].status = "certain",
    m => m.current.appTotal = 35, m => m.appTotalStatus = "below_minimum",
    m => m.releases[0].verified = "private", m => m.versions.release = "example.invalid",
    m => m.trend.domains.firstSeen = "unsafe", m => m.trend.domains.direction = "unsafe",
    m => m.periods[0].points[0].infrastructureShare = "unsafe", m => m.appTotalStatus = "unsafe",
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
