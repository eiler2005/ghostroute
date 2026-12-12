import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  ensureConsoleSchema, normalizeSnapshot, rebuildAllTrafficReadModels, repairAggregateRange,
} from "../scripts/lib/normalize.mjs";

const start = "2026-05-10T10:00:00.000Z";
const middle = "2026-05-10T11:00:00.000Z";
const end = "2026-05-10T12:00:00.000Z";
const bounds = { fromUtc: start, toUtc: end, computedAt: end };

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  return db;
}

function addFact(db, id, event, collected, bytes) {
  normalizeSnapshot(db, id, "traffic_facts", collected, { traffic_facts: [{
    fact_id: String(id), client_key: "fixture", client_label: "Fixture", channel: "Home Wi-Fi/LAN",
    destination: "example.invalid", event_ts_utc: event, bytes, unknown_bytes: bytes,
  }] });
}

function history(db) {
  return db.prepare("select bucket_start_utc, sum(bytes) bytes from client_traffic_5min group by bucket_start_utc order by 1").all();
}

test("different route labels with the same measured split share one aggregate primary key", t => {
  const db = fixture(t);
  normalizeSnapshot(db, 1, "traffic_facts", middle, {
    traffic_facts: ["VPS", "Mixed", "Direct"].map((route, i) => ({
      fact_id: String(i), client_key: "fixture", client_label: "Fixture", channel: "Home Wi-Fi/LAN",
      destination: "example.invalid", event_ts_utc: start, route, bytes: 100,
      via_vps_bytes: 50, direct_bytes: 40, unknown_bytes: 10,
    })),
  });
  assert.equal(repairAggregateRange(db, bounds).factCount, 3);
  for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
    assert.deepEqual(db.prepare(`select route, bytes, via_vps_bytes, direct_bytes, unknown_bytes from ${table}`).all(), [
      { route: "Mixed", bytes: 300, via_vps_bytes: 150, direct_bytes: 120, unknown_bytes: 30 },
    ]);
  }
});

test("full CLI preview and execution both reject an empty range without dropping history", async t => {
  const db = fixture(t);
  addFact(db, 1, start, start, 10);
  rebuildAllTrafficReadModels(db, bounds);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ghostroute.db");
  await db.backup(file);
  const cli = path.resolve(import.meta.dirname, "../scripts/repair-aggregates.mjs");
  const run = flags => {
    const result = spawnSync(process.execPath, [cli, "--full", "--from", end, "--to", "2026-05-10T13:00:00Z", ...flags], {
      env: { ...process.env, GHOSTROUTE_CONSOLE_DATA_DIR: dir }, encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, "missing_source");
    assert.equal(output.repaired, false);
    return output.plan;
  };
  const preview = run(["--dry-run"]);
  assert.equal(preview.allowed, false);
  assert.deepEqual(run([]), preview);
  const after = new Database(file, { readonly: true });
  try { assert.deepEqual(history(after), history(db)); } finally { after.close(); }
});

test("event-time repair reads and preflight use indexed ranges on retained history", t => {
  const db = fixture(t);
  db.exec(`with recursive seq(n) as (values(1) union all select n+1 from seq where n<20000)
    insert into normalized_flows(snapshot_id,snapshot_type,collected_at,event_ts_utc,raw_json)
    select n,'traffic_facts','2026-05-10T10:21:00.000Z',
      strftime('%Y-%m-%dT%H:%M:%fZ','2026-04-01','+'||n||' minutes'),'{}' from seq`);
  addFact(db, 20001, middle, end, 10);
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = sql => {
    if (/from normalized_flows\s+where case/i.test(sql)) {
      plans.push(prepare(`explain query plan ${sql}`).all(start, end).map(row => row.detail).join(" "));
    }
    return prepare(sql);
  };
  const result = repairAggregateRange(db, bounds);
  assert.equal(result.source.normalized_flows.rows, 1);
  assert.equal(result.factCount, 1);
  assert.ok(plans.length >= 2);
  for (const plan of plans) assert.match(plan, /SEARCH .*idx_normalized_flows_aggregate_time/);
});

test("full repair keeps history with empty, DNS-only, or partially retained traffic sources", t => {
  const db = fixture(t);
  addFact(db, 1, start, start, 10);
  addFact(db, 2, middle, middle, 20);
  addFact(db, 3, "2026-05-10T11:30:00Z", "2026-05-10T11:31:00Z", 40);
  assert.equal(rebuildAllTrafficReadModels(db, bounds).repaired, true);
  const before = history(db);
  assert.equal(before.length, 3);
  const outside = rebuildAllTrafficReadModels(db, { ...bounds, fromUtc: end, toUtc: "2026-05-10T13:00:00Z" });
  assert.equal(outside.status, "missing_source");
  assert.equal(outside.repaired, false);
  assert.deepEqual(history(db), before);
  for (const [status, mutate] of [
    ["partial", () => db.exec("delete from normalized_flows where snapshot_id=2")],
    ["missing_source", () => db.exec("delete from normalized_flows")],
    ["partial", () => normalizeSnapshot(db, 4, "dns", middle, { queries: [{ domain: "example.invalid", count: 1 }] })],
  ]) {
    mutate();
    const preview = rebuildAllTrafficReadModels(db, { ...bounds, dryRun: true });
    assert.deepEqual(history(db), before);
    const result = rebuildAllTrafficReadModels(db, bounds);
    assert.equal(result.status, status);
    assert.equal(result.repaired, false);
    assert.equal(result.plan.allowed, false);
    assert.deepEqual(result.plan, preview.plan);
    assert.deepEqual(history(db), before);
  }
});

test("full repair rejects incomplete coarse totals and supports a complete mixed rebuild", t => {
  const db = fixture(t);
  addFact(db, 1, start, start, 10);
  addFact(db, 2, middle, middle, 20);
  normalizeSnapshot(db, 3, "dns", middle, { queries: [{ domain: "example.invalid", count: 2 }] });
  assert.equal(rebuildAllTrafficReadModels(db, bounds).repaired, true);
  assert.equal(rebuildAllTrafficReadModels(db, bounds).repaired, true);
  db.exec("delete from normalized_dns");
  const noDns = rebuildAllTrafficReadModels(db, bounds);
  assert.equal(noDns.repaired, false);
  assert.ok(noDns.plan.gaps.some(row => row.table === "dns_log_5min"));
  normalizeSnapshot(db, 3, "dns", middle, { queries: [{ domain: "example.invalid", count: 2 }] });
  db.exec("delete from normalized_flows where snapshot_id=1; delete from client_traffic_5min; delete from client_traffic_hourly");
  const partial = rebuildAllTrafficReadModels(db, bounds);
  assert.ok(partial.plan.gaps.some(row => row.table === "client_traffic_daily"));
  assert.equal(db.prepare("select sum(bytes) from client_traffic_daily").pluck().get(), 30);
});

test("full repair respects expired raw history and rolls back a failed rebuild", t => {
  const db = fixture(t);
  addFact(db, 1, start, start, 10);
  addFact(db, 2, middle, middle, 20);
  const preview = rebuildAllTrafficReadModels(db, { ...bounds, dryRun: true });
  assert.deepEqual(history(db), []);
  const initial = rebuildAllTrafficReadModels(db, bounds);
  assert.equal(initial.repaired, true);
  assert.deepEqual(initial.plan, preview.plan);
  const before = history(db);
  db.exec("create trigger fail_rebuild before insert on client_traffic_5min begin select raise(abort,'fixture failure'); end");
  assert.throws(() => rebuildAllTrafficReadModels(db, bounds), /fixture failure/);
  assert.deepEqual(history(db), before);
  db.exec("drop trigger fail_rebuild; delete from normalized_flows where snapshot_id=1; delete from client_traffic_5min");
  const result = rebuildAllTrafficReadModels(db, { computedAt: end });
  assert.equal(result.status, "partial");
  assert.equal(result.repaired, false);
  assert.equal(db.prepare("select sum(bytes) from client_traffic_hourly").pluck().get(), 30);
});

for (const hour of [10, 20]) {
  test(`late facts retained across adjacent repair ranges at ${hour + 1} UTC`, t => {
    const db = fixture(t);
    const at = (hours, minutes) => new Date(Date.UTC(2026, 4, 10, hour + hours, minutes)).toISOString();
    addFact(db, 1, at(0, 20), at(0, 21), 10);
    addFact(db, 2, at(0, 59), at(1, 1), 20);
    addFact(db, 3, "", at(1, 31), 40);
    const range = (from, to) => ({ fromUtc: at(from, 0), toUtc: at(to, 0), computedAt: at(2, 0) });
    const all = repairAggregateRange(db, range(0, 2));
    assert.equal(all.factCount, 3);
    const expected = history(db);
    assert.deepEqual(expected.map(row => row.bytes), [10, 20, 40]);
    for (const i of [0, 1, 1, 0]) {
      const step = repairAggregateRange(db, range(i, i + 1));
      assert.equal(step.source.normalized_flows.rows, i === 0 ? 2 : 1);
      assert.deepEqual(history(db), expected);
    }
    const split = at(0, 58);
    for (const part of [{ fromUtc: split }, { toUtc: split }]) {
      repairAggregateRange(db, { ...range(0, 2), ...part });
      assert.deepEqual(history(db), expected);
    }
  });
}
