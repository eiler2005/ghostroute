import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { midnightSql, publishMidnightProof } from "../lib/accounting/midnight-proof.mjs";
import { updateHistory } from "../lib/release-quality/history.mjs";
import { assessRelease, emptyBytes } from "../lib/release-quality/criteria.mjs";
import { releaseVersions } from "../lib/release-quality/versions.mjs";

const midnight = Date.parse("2026-01-01T00:00:00+03:00");
const minute = 60_000, now = midnight + 100 * minute;
const iso = time => new Date(time).toISOString();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "midnight-"));
  const file = join(dir, "traffic-midnight.json");
  const history = join(dir, "traffic-types", "release-history.json");
  const db = new DatabaseSync(join(dir, "ghostroute.db"));
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(`
    create table traffic_facts(event_ts_utc text, collected_at text, traffic_class text, evidence_level text,
      bytes integer, bytes_up integer, bytes_down integer);
    create index idx_traffic_facts_expiry on traffic_facts(coalesce(nullif(event_ts_utc, ''), collected_at), traffic_class);
  `);
  const insert = db.prepare("insert into traffic_facts values(?, ?, 'client', ?, ?, ?, ?)");
  const recent = Array.from({ length: 18 }, (_, i) => {
    const time = midnight + (5 * i - 29) * minute;
    for (let j = 0; j < 2; j++) insert.run(iso(time), iso(now), "flow_sample", 50, 20, 30);
    insert.run(iso(time), iso(now), "counter", 700, 500, 200);
    return { time, facts: 2, verified: true, late: i < 6, flowBytes: 100, uploadBytes: 40, downloadBytes: 60,
      namedBytes: 80, appBytes: 70, tcpBytes: 30, udpBytes: 70, private: "excluded" };
  });
  for (const offset of [-31, 60]) insert.run(iso(midnight + offset * minute), iso(now), "flow_sample", 1, 0, 1);
  mkdirSync(join(dir, "traffic-types"));
  function save() { writeFileSync(history, JSON.stringify({ qualitySchemaVersion: 1, recent })); }
  save();
  return { dir, db, file, history, recent, save };
}

test("the actual history writer preserves the receipts read by the midnight verifier", t => {
  const { dir, history, recent } = fixture(t);
  const versions = releaseVersions("ca11000", "aaaaaaa");
  let state;
  for (const offset of [0, 9]) {
    const polls = recent.slice(offset, offset + 9).map(p => ({ ...emptyBytes(), ...p, gapBytes: 10 }));
    const result = { status: "insufficient", polls: 9, reasons: [], coverage: {
      lastSampleUtc: iso(polls.at(-1).time), flowBytes: 900, destinations: { identifiedBytes: 720 },
      applications: { identifiedCatalogBytes: 630 }, dns: { namedBytes: 0 },
    } };
    const release = assessRelease(result, polls, polls.map(p => ({ ts: iso(p.time), facts: p.facts })), versions);
    state = updateHistory(state, { generatedAt: iso(polls.at(-1).time), intelligence: { release } }, now);
  }
  assert.equal(state.recent.length, 18);
  assert.ok(state.recent.every(p => p.facts === 2 && p.verified === true && !Object.hasOwn(p, "private")));
  writeFileSync(history, JSON.stringify(state));
  assert.equal(publishMidnightProof(dir, now).status, "pass");
});

test("Moscow 6+12 uses the expiry index, preserves the ledger and records one private daily proof", t => {
  const { dir, db, file } = fixture(t);
  const plan = db.prepare("explain query plan " + midnightSql).all(iso(midnight - 30 * minute), iso(midnight + 60 * minute));
  assert.ok(plan.some(r => /SEARCH traffic_facts USING INDEX idx_traffic_facts_expiry/.test(r.detail)));
  assert.ok(!plan.some(r => /SCAN traffic_facts/.test(r.detail)));
  const before = db.prepare("pragma data_version").get();
  for (const time of [now - 1, midnight + 240 * minute]) assert.equal(publishMidnightProof(dir, time), null);
  assert.equal(existsSync(file), false);
  const proof = publishMidnightProof(dir, now);
  assert.equal(proof.status, "pass");
  assert.equal(proof.dayMsk, "2026-01-01");
  assert.equal(proof.beforeMidnight, 6);
  assert.equal(proof.afterMidnight, 12);
  assert.deepEqual(proof.totals, { facts: 36, flowBytes: 1800, uploadBytes: 720, downloadBytes: 1080,
    namedBytes: 1440, appBytes: 1260, tcpBytes: 540, udpBytes: 1260 });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, "utf8"), /excluded|recent|event_ts_utc/);
  assert.equal(publishMidnightProof(dir, now + 1), null);
  assert.deepEqual(JSON.parse(readFileSync(file)), proof);
  assert.deepEqual(db.prepare("pragma data_version").get(), before);
  assert.equal(publishMidnightProof(dir, now + 86_400_000).status, "partial");
});

test("incomplete or inconsistent observations remain partial and retry through the last eligible millisecond", t => {
  const { dir, db, file, recent, save } = fixture(t);
  const last = recent.pop();
  save();
  assert.equal(publishMidnightProof(dir, now).reason, "poll_count");
  recent.push(last);
  for (const patch of [{ verified: false }, { facts: 1 }, { uploadBytes: 60, downloadBytes: 40 }, { tcpBytes: 29 },
    { appBytes: 81 }, { namedBytes: 101 }, { time: last.time - 1 }, { time: recent[16].time }]) {
    recent[17] = { ...last, ...patch };
    save();
    assert.equal(publishMidnightProof(dir, now).status, "partial");
  }
  recent[17] = last;
  save();
  db.exec("update traffic_facts set bytes_up = 21, bytes_down = 29 where rowid = 1");
  assert.equal(publishMidnightProof(dir, now).reason, "mismatch");
  db.exec("update traffic_facts set bytes_up = 20, bytes_down = 30 where rowid = 1");
  assert.equal(publishMidnightProof(dir, midnight + 240 * minute - 1).status, "pass");
  assert.equal(JSON.parse(readFileSync(file)).status, "pass");
  assert.ok(!readdirSync(dir).some(f => f.endsWith(".tmp")));
});

test("exact timestamps must agree and both clock phase and spacing obey the 30 second tolerance", t => {
  const { dir, db, recent, save } = fixture(t);
  function shift(i, delta) {
    const poll = recent[i];
    db.prepare("update traffic_facts set event_ts_utc = ? where event_ts_utc = ?").run(iso(poll.time + delta), iso(poll.time));
    poll.time += delta;
    save();
  }
  shift(0, -30_000);
  shift(1, 30_000);
  assert.equal(publishMidnightProof(dir, now).reason, "timestamp");
  shift(1, -30_000);
  shift(17, 31_000);
  assert.equal(publishMidnightProof(dir, now).reason, "timestamp");
  shift(17, -1000);
  assert.equal(publishMidnightProof(dir, now).status, "pass");
});

test("a busy database yields a partial result and the next full run can retry", t => {
  const { dir, db } = fixture(t);
  db.exec("begin exclusive");
  assert.equal(publishMidnightProof(dir, now).reason, "unavailable");
  db.exec("rollback");
  assert.equal(publishMidnightProof(dir, now + 15 * minute).status, "pass");
});

test("missing worker is a no-op, bad history or missing index cannot fail the collector or trigger a scan", t => {
  const { dir, db, history, file, save } = fixture(t);
  rmSync(history);
  assert.equal(publishMidnightProof(dir, now), null);
  assert.equal(existsSync(file), false);
  writeFileSync(history, "{");
  assert.equal(publishMidnightProof(dir, now).reason, "unavailable");
  writeFileSync(history, "{}");
  assert.equal(publishMidnightProof(dir, now).reason, "invalid_history");
  save();
  db.exec("drop index idx_traffic_facts_expiry");
  assert.equal(publishMidnightProof(dir, now).reason, "unavailable");
  rmSync(file);
  mkdirSync(file);
  assert.equal(publishMidnightProof(dir, now).reason, "publication");
  assert.ok(!readdirSync(dir).some(f => f.endsWith(".tmp")));
});
