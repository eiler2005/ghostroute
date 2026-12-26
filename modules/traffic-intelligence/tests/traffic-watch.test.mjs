import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { trafficStatus, watchTrafficOnce } from "../bin/traffic-watch.mjs";

const command = fileURLToPath(new URL("../bin/traffic-watch.mjs", import.meta.url));
const now = Date.parse("2026-03-16T08:42:00.000Z");
const iso = ms => new Date(ms).toISOString();
const nameAt = (kind, time = now) => `traffic_${kind}-${iso(time).replace(/[:.]/g, "-")}.json`;
const archived = time => `report-${time}.json`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "traffic-watch-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const snapshots = join(root, "snapshots");
  const out = join(root, "out");
  mkdirSync(snapshots);
  mkdirSync(out);
  return { root, snapshots, out, latest: join(out, "latest.json"), state: join(out, "watch-state.json"),
    history: join(out, "history") };
}

function report(generated = now - 60_000, processed = now) {
  return { diagnosticOnly: true, generatedAt: iso(generated), processedAt: iso(processed), status: "below_minimum",
    polls: 9,
    reasons: ["private-fixture-reason"], minimumPct: 45, appsMinimumPct: 80, destinationsPass: false, appsPass: false,
    coverage: { firstSampleUtc: iso(generated - 600_000), lastSampleUtc: iso(generated - 300_000), flowBytes: 1200 } };
}

function publish(latest, value) {
  writeFileSync(latest, JSON.stringify(value), { mode: 0o600 });
}

test("the first check waits for a pair and archives one generation per quarter hour", t => {
  const { snapshots, out, latest, state, history } = fixture(t);
  const seen = [];
  watchTrafficOnce(snapshots, out, { now, run: (...args) => { seen.push(args); return { status: 2 }; } });
  assert.deepEqual(seen, [[snapshots, out]]);
  assert.equal(trafficStatus(out, "en", now).code, 1);
  assert.equal(existsSync(latest), false);
  assert.equal(existsSync(state), false);
  assert.deepEqual(readdirSync(history), []);

  const first = report();
  watchTrafficOnce(snapshots, out, { now, run: () => { publish(latest, first); return { status: 0 }; } });
  const archive = join(history, archived(Date.parse(first.generatedAt)));
  assert.deepEqual(JSON.parse(readFileSync(archive, "utf8")), first);
  const before = statSync(archive, { bigint: true });
  assert.equal(before.mode & 0o777n, 0o600n);
  watchTrafficOnce(snapshots, out, { now: now + 60_000, run: () => ({ status: 0 }) });
  assert.equal(statSync(archive, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.equal(statSync(archive, { bigint: true }).ino, before.ino);
  const next = report(now, now + 60_000);
  watchTrafficOnce(snapshots, out, { now: now + 60_000, run: () => { publish(latest, next); return { status: 0 }; } });
  assert.deepEqual(readdirSync(history), [archived(Date.parse(first.generatedAt))]);
  assert.deepEqual(JSON.parse(readFileSync(latest, "utf8")), next);
  const following = now + 300_000;
  watchTrafficOnce(snapshots, out, { now: following, run: () => { publish(latest, report(following)); return { status: 0 }; } });
  assert.deepEqual(readdirSync(history).sort(), [archived(Date.parse(first.generatedAt)), archived(following)]);
});

test("a failed generation stays blocked across checks and recovers only when ready inputs change", t => {
  const { snapshots, out, latest, state } = fixture(t);
  const first = report();
  publish(latest, first);
  writeFileSync(join(snapshots, nameAt("facts")), "fixture");
  let runs = 0;
  const run = () => { runs++; return { status: 1, stderr: "private-fixture-input" }; };
  watchTrafficOnce(snapshots, out, { now, run });
  assert.equal(runs, 1);
  const before = statSync(state, { bigint: true });
  assert.equal(before.mode & 0o777n, 0o600n);
  assert.doesNotMatch(readFileSync(state, "utf8"), /private-fixture|traffic_facts|snapshots/);
  assert.deepEqual(JSON.parse(readFileSync(latest, "utf8")), first);
  const status = trafficStatus(out, "en", now);
  assert.equal(status.code, 1);
  assert.match(status.text, /Snapshot validation or processing failed/);
  assert.match(status.text, /Traffic coverage — diagnostic only/);
  writeFileSync(join(snapshots, nameAt("evidence") + ".tmp"), "unfinished");
  writeFileSync(join(snapshots, nameAt("facts", now - 60_000)), "older");
  watchTrafficOnce(snapshots, out, { now: now + 60_000, run });
  assert.equal(runs, 1);
  assert.equal(statSync(state, { bigint: true }).mtimeNs, before.mtimeNs);
  const evidence = join(snapshots, nameAt("evidence"));
  symlinkSync("absent", evidence);
  watchTrafficOnce(snapshots, out, { now: now + 90_000, run });
  assert.equal(runs, 2);
  rmSync(evidence);
  writeFileSync(evidence, "ready");
  watchTrafficOnce(snapshots, out, { now: now + 120_000, run: () => { runs++; return { status: 2 }; } });
  assert.equal(trafficStatus(out, "en", now).code, 1);
  watchTrafficOnce(snapshots, out, { now: now + 180_000, run: () => { runs++; return { status: 0 }; } });
  assert.equal(runs, 4);
  assert.equal(existsSync(state), false);
  assert.equal(trafficStatus(out, "en", now).code, 0);
});

test("timeout and a killed worker leave only generic failure data", t => {
  const { snapshots, out, latest } = fixture(t);
  publish(latest, report());
  for (const [time, result, pattern] of [
    [now - 1000, { status: null, error: { code: "ETIMEDOUT", message: "private-fixture" } }, /timed out/],
    [now, { status: null, signal: "SIGABRT", stderr: "private-fixture" }, /stopped unexpectedly/],
  ]) {
    writeFileSync(join(snapshots, nameAt("facts", time)), "ready");
    watchTrafficOnce(snapshots, out, { now, run: () => result });
    const status = trafficStatus(out, "en", now);
    assert.equal(status.code, 1);
    assert.match(status.text, pattern);
    assert.doesNotMatch(status.text, /private-fixture|SIGABRT/);
  }
});

test("status uses source time for freshness, independently of release status and processing time", t => {
  const { out, latest } = fixture(t);
  const atLimit = now - 45 * 60_000;
  const atCutoff = report(atLimit);
  atCutoff.coverage.lastSampleUtc = iso(atLimit);
  publish(latest, atCutoff);
  const fresh = trafficStatus(out, "ru", now);
  assert.equal(fresh.code, 0);
  assert.match(fresh.text, /Traffic Intelligence/);
  assert.ok(fresh.text.includes(iso(atLimit)) && fresh.text.includes(iso(now)));
  assert.match(fresh.text, /Опросы — 9/);
  assert.doesNotMatch(fresh.text, /private-fixture|проверка допуска|ниже минимума/i);
  assert.equal(trafficStatus(out, "en", now + 1).code, 1);
  assert.match(trafficStatus(out, "en", now + 1).text, /stale/);
  publish(latest, report(now - 46 * 60_000, Date.now()));
  const status = spawnSync(process.execPath, [command, "status", out, "en"], { encoding: "utf8" });
  assert.equal(status.status, 1);
  assert.match(status.stdout, /Traffic Intelligence/);
  assert.doesNotMatch(status.stdout + status.stderr, /private-fixture|traffic-watch-/);
});

test("a fresh envelope with saved pass still shows the age and absence of recent measurements", t => {
  const { out, latest } = fixture(t);
  const old = report(now - 60_000);
  old.status = "pass";
  old.coverage.lastSampleUtc = iso(now - 11 * 60_000);
  publish(latest, old);
  const status = trafficStatus(out, "en", now);
  assert.match(status.text, /Observation age — 11 min/);
  assert.match(status.text, /No observations in the last 10 minutes/);
  assert.match(status.text, /Polls — 9/);
  assert.doesNotMatch(status.text, /release check|requirements met/i);
  assert.equal(status.code, 0);
  old.coverage.lastSampleUtc = iso(now - 46 * 60_000);
  publish(latest, old);
  assert.equal(trafficStatus(out, "en", now).code, 1);
  old.coverage.lastSampleUtc = null;
  publish(latest, old);
  const noObservations = trafficStatus(out, "en", now);
  assert.equal(noObservations.code, 1);
  assert.match(noObservations.text, /No saved observations/);
});

test("the watcher lets a successful worker recover malformed latest data", t => {
  const { snapshots, out, latest, state, history } = fixture(t);
  assert.match(trafficStatus(out, "en", now).text, /No saved diagnostic result/);
  for (const corrupt of ["{private-fixture-malformed", JSON.stringify({ ...report(), generatedAt: "private-fixture-date" })]) {
    writeFileSync(latest, corrupt);
    const unusable = trafficStatus(out, "en", now);
    assert.equal(unusable.code, 1);
    assert.match(unusable.text, /No saved diagnostic result/);
    assert.doesNotMatch(unusable.text, /private-fixture/);
    watchTrafficOnce(snapshots, out, { now, run: () => ({ status: 2 }) });
    assert.equal(readFileSync(latest, "utf8"), corrupt);
    assert.equal(existsSync(state), true);
    writeFileSync(join(snapshots, nameAt("facts")), "fixture");
    writeFileSync(join(snapshots, nameAt("evidence")), "fixture");
    const repaired = report();
    watchTrafficOnce(snapshots, out, { now, run: () => { publish(latest, repaired); return { status: 0 }; } });
    assert.equal(existsSync(state), false);
    assert.equal(trafficStatus(out, "en", now).code, 0);
    assert.deepEqual(JSON.parse(readFileSync(latest, "utf8")), repaired);
    assert.deepEqual(readdirSync(history), [archived(Date.parse(repaired.generatedAt))]);
  }
});

test("retention removes old and surplus owned regular reports while preserving other files", t => {
  const { snapshots, out, history } = fixture(t);
  mkdirSync(history);
  for (let i = 0; i < 673; i++) writeFileSync(join(history, archived(now - i)), "{}");
  const expired = join(history, archived(now - 7 * 24 * 60 * 60_000));
  writeFileSync(expired, "{}");
  writeFileSync(join(history, "other-0000000000000.json"), "keep");
  const symlink = join(history, "report-0000000000000.json");
  symlinkSync("other-0000000000000.json", symlink);
  watchTrafficOnce(snapshots, out, { now, run: () => ({ status: 2 }) });
  assert.equal(existsSync(expired), false);
  assert.equal(existsSync(join(history, archived(now - 672))), false);
  assert.equal(readdirSync(history).length, 674);
  assert.equal(readFileSync(join(history, "other-0000000000000.json"), "utf8"), "keep");
  assert.equal(lstatSync(symlink).isSymbolicLink(), true);
});

test("watch runs its sibling immediately under the heap limit and suppresses child output", { timeout: 5000 }, async t => {
  const { root, snapshots, out, latest, history } = fixture(t);
  mkdirSync(join(root, "bin"));
  symlinkSync(fileURLToPath(new URL("../lib", import.meta.url)), join(root, "lib"), "dir");
  copyFileSync(command, join(root, "bin/traffic-watch.mjs"));
  const generated = Date.now() - 1000;
  writeFileSync(join(root, "bin/traffic-snapshot.mjs"), `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    if (!process.execArgv.includes("--max-old-space-size=640") || process.argv[2] !== ${JSON.stringify(snapshots)}) process.exit(1);
    console.log("private-fixture-child-stdout");
    console.error("private-fixture-child-stderr");
    writeFileSync(join(process.argv[3], "latest.json"), ${JSON.stringify(JSON.stringify(report(generated, Date.now())))}, { mode: 0o600 });
  `);
  const child = spawn(process.execPath, [join(root, "bin/traffic-watch.mjs"), "watch", snapshots, out]);
  const closed = once(child, "close");
  let output = "";
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  try {
    for (let n = 0; n < 100 && !existsSync(join(history, archived(generated))); n++) await delay(20);
    assert.equal(existsSync(latest), true);
    assert.equal(existsSync(join(history, archived(generated))), true);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
  assert.doesNotMatch(output, /private-fixture-child/);
});
