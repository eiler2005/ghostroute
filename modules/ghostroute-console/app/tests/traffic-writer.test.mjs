import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema, insertNormalizedSnapshot } from "../scripts/lib/normalize.mjs";
import { rebuildHourlyAggregates, rebuildPreparedWindows } from "../../../traffic-intelligence/lib/accounting/ledger.mjs";
import { recordDailyCounterVolumes } from "../../../traffic-intelligence/lib/accounting/daily-counter-volume.mjs";

// Exercise the application-owned writer against the real Traffic Intelligence
// transaction. Catch unbounded reads without a platform-dependent RSS budget.
test("writer streams destination layers and preserves every publication on replay", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const now = "2026-02-11T12:23:00.000Z";
  const { lastInsertRowid } = db.prepare(`insert into snapshots(type,collected_at,source,path,payload_json)
    values('traffic_facts',?,'test','test','{}')`).run(now);
  const insert = db.prepare(`insert into normalized_flows(snapshot_id,snapshot_type,collected_at,event_ts_utc,
    client,channel,destination,route,confidence,bytes,connections,traffic_class,direct_bytes,raw_json)
    values(?,'traffic_facts',?,?,'Fixture','Home Wi-Fi/LAN',?,'Direct','exact',?,2,'client',?,?)`);
  for (let i = 0; i <= 256; i++) {
    // The final row replaces the first and must survive the second publication.
    const n = i % 256;
    const event = new Date(Date.parse(now) - (1 + n % 61) * 300000).toISOString();
    insert.run(lastInsertRowid, now, event, `host-${n}.invalid`, i + 1, i + 1,
      JSON.stringify({ fact_id: `test-${n}`, measurement_role: "volume", pad: "x".repeat(1600) }));
  }
  const prepare = db.prepare.bind(db);
  const scans = new Set();
  t.mock.method(db, "prepare", sql => {
    const stmt = prepare(sql);
    const match = /from (client_destination_traffic_\w+) d\s+left join destination_enrichment/i.exec(sql)
      || /select \* from (client_destination_traffic_\w+)\s+where/i.exec(sql);
    if (match) {
      const cursor = stmt.iterate.bind(stmt);
      stmt.iterate = (...args) => {
        scans.add(match[1]);
        return cursor(...args);
      };
      stmt.all = () => assert.fail(`bulk destination read from ${match[1]}`);
    }
    return stmt;
  });
  const publish = db.transaction(() => rebuildPreparedWindows(db, now));
  const read = () => prepare("select kind,window,traffic_class,payload_json from traffic_window_snapshots order by 1,2,3").all();
  assert.equal(publish().factCount, 256);
  const first = read();
  assert.ok(first.length >= 45);
  const counts = prepare("select json_extract(detail_json, '$.fact_count') as n from aggregate_state where n is not null").all();
  assert.ok(counts.length > 0);
  assert.ok(counts.every(row => row.n === 256), "writer metadata must keep the original deduplicated fact count");
  assert.equal(scans.size, 5);
  for (const table of ["client_traffic_5min", "client_destination_traffic_daily", "client_destination_by_lane"]) {
    const where = table.endsWith("_lane") ? "where bucket_granularity='day'" : "";
    assert.equal(prepare(`select sum(bytes) as n from ${table} ${where}`).get().n, 256 * 257 / 2 + 256);
  }
  assert.equal(publish().factCount, 256);
  assert.deepEqual(read(), first);
});

const now = "2026-03-16T13:00:00.000Z";
const early = "2026-03-16T02:05:00.000Z";
const late = "2026-03-16T12:15:00.000Z";
const sample = { fact_id: "one", client_key: "fixture", client_label: "Fixture", channel: "Home Wi-Fi/LAN",
  traffic_class: "client", event_ts_utc: early, evidence_level: "flow_sample", measurement_role: "volume",
  destination: "source.invalid", route: "Unknown", bytes: 42, unknown_bytes: 42, connections: 1 };
const later = { ...sample, fact_id: "two", event_ts_utc: late, bytes: 15, unknown_bytes: 15 };

test("the hourly rebuild cannot expose a partial replacement after a failed insert", t => {
  const { db, ingest, publish } = fixture(t);
  ingest([sample, later]);
  publish();
  rebuildHourlyAggregates(db);
  const read = () => db.prepare("select * from hourly_traffic order by hour_key, route").all();
  const original = read();
  assert.equal(original.length, 2);
  db.exec(`create temp trigger fail_second before insert on hourly_traffic
    when (select count(*) from hourly_traffic) = 1 begin select raise(abort,'simulated failure'); end`);
  assert.throws(() => rebuildHourlyAggregates(db), /simulated failure/);
  assert.deepEqual(read(), original);
});

test("unchanged route evidence survives replay without writes, corrections still replace it", t => {
  const { db, ingest, publish } = fixture(t);
  ingest([sample]);
  publish();
  const read = () => db.prepare("select bucket_granularity,bytes,client_label from client_route_evidence_defects order by 1").all();
  const original = read();
  assert.equal(original.length, 5);
  db.exec(`create temp table evidence_writes(v integer);
    create temp trigger audit_insert after insert on client_route_evidence_defects begin insert into evidence_writes values(1); end;
    create temp trigger audit_delete after delete on client_route_evidence_defects begin insert into evidence_writes values(-1); end;`);
  publish("2026-03-16T13:05:00.000Z");
  assert.deepEqual(read(), original);
  assert.equal(db.prepare("select count(*) from evidence_writes").pluck().get(), 0);
  ingest([{ ...sample, bytes: 70, unknown_bytes: 70 }], "2026-03-16T13:06:00.000Z");
  publish("2026-03-16T13:10:00.000Z");
  assert.deepEqual(read(), original.map(row => ({ ...row, bytes: 70 })));
  db.exec("update client_route_evidence_defects set client_label = 'stale'");
  publish("2026-03-16T13:15:00.000Z");
  assert.deepEqual(read(), original.map(row => ({ ...row, bytes: 70 })));
});

const at = minute => new Date(Date.UTC(2026, 2, 16, 11, minute)).toISOString();
const counter = (id, from, to, bytes) => ({
  ...sample, fact_id: id, evidence_level: "counter", destination_kind: "unattributed_counter",
  destination: "", bytes, unknown_bytes: bytes, measurement_scope: "lan", event_ts_utc: at(to),
  interval_start_utc: at(from), interval_end_utc: at(to),
});

test("a later adjacent pair replaces an interim counter before checking nested intervals", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([counter("interim", 30, 36, 60)], at(36));
  publish();
  assert.equal(total(), 60);
  const first = counter("first", 30, 35, 50);
  const second = counter("second", 35, 40, 50);
  ingest([first, second], at(41));
  assert.equal(publish().factCount, 2);
  assert.equal(total(), 100);
  assert.deepEqual(db.prepare("select bytes from client_traffic_5min order by bucket_start_utc").pluck().all(), [50, 50]);
  assert.equal(db.prepare("select count(*) from traffic_facts").pluck().get(), 3);
  assert.equal(publish().reusedBuckets, 2);
  compare();
  for (const [minute, fact, expected] of [[42, second, 100], [43, first, 100], [44, counter("second", 35, 40, 55), 105]]) {
    ingest([fact], at(minute));
    assert.equal(publish().factCount, 2);
    assert.equal(total(), expected);
    compare();
  }
});

test("a counter cannot claim an adjacent interval of another series or a detail row", t => {
  for (const change of [{ measurement_scope: "other" }, { client_ip: "192.0.2.9" }, { measurement_role: "detail" }]) {
    const { ingest, publish, total } = fixture(t);
    ingest([counter("interim", 30, 36, 60)], at(36));
    ingest([counter("first", 30, 35, 50), { ...counter("second", 35, 40, 50), ...change }], at(41));
    publish();
    assert.equal(total(), change.measurement_role ? 60 : 110);
  }
});

test("only an eligible volume counter can replace a legacy profile sample", t => {
  const { ingest, publish, total } = fixture(t);
  const profile = { ...sample, event_ts_utc: at(36), sample_id: "part", allocation_basis: "home_reality_connection_share" };
  const volume = { ...counter("volume", 30, 36, 60), sample_id: "part" };
  ingest([profile, { ...volume, measurement_role: "detail" }], at(37));
  publish();
  assert.equal(total(), 42);
  ingest([volume], at(38));
  publish();
  assert.equal(total(), 60);
});

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const ingest = (facts, collectedAt = now) => insertNormalizedSnapshot(db, {
    type: "traffic_facts", collectedAt, command: "fixture", file: "fixture",
    payload: { schema_version: 3, traffic_facts: facts },
  });
  const publish = (at = now) => rebuildPreparedWindows(db, at);
  const read = () => db.prepare("select kind,window,traffic_class,payload_json from traffic_window_snapshots order by 1,2,3").all();
  const total = () => db.prepare("select sum(bytes) from client_traffic_5min").pluck().get();
  const compare = (at = now) => {
    const actual = read();
    assert.equal(actual.filter(row => !["dns_counts", "profile_activity"].includes(row.kind)).length, 45);
    assert.deepEqual(actual.filter(row => row.kind === "profile_activity").map(row => [row.window, row.traffic_class]),
      [["month", "all"], ["today", "all"], ["week", "all"]]);
    assert.equal(actual.filter(row => row.kind === "dns_counts").length, 3);
    const rebuilt = rebuildPreparedWindows(db, at, { incremental: false });
    assert.equal(rebuilt.reusedBuckets, 0);
    assert.deepEqual(read(), actual);
  };
  return { db, ingest, publish, read, total, compare };
}

function counterWindowFixture(t, day) {
  const { db, ingest, publish } = fixture(t);
  const ip = "10.77.0.42";
  const label = "lan-host-01";
  const current = `2026-06-${day}T08:05:00.000Z`;
  const collectedAt = `2026-06-${day}T08:10:00.000Z`;
  const computedAt = `2026-06-${day}T09:00:00.000Z`;
  const volume = { ...sample, client_key: ip, client_ip: ip, client_label: label,
    destination: "", destination_kind: "unattributed_counter", evidence_level: "counter",
    event_ts_utc: current };
  const detail = { ...sample, client_key: ip, client_ip: ip, client_label: label,
    fact_id: "detail", event_ts_utc: current, measurement_role: "detail", bytes: 12, unknown_bytes: 12 };
  insertNormalizedSnapshot(db, {
    type: "traffic_summary", collectedAt, command: "fixture", file: "fixture",
    payload: { devices: [{ id: ip, ip, label, channel: sample.channel, total_bytes: 100,
      direct_bytes: 100, evidence: ["lan-device-counters.tsv"] }] },
  });
  const dashboard = (window, trafficClass = "all") => JSON.parse(db.prepare(`select payload_json from traffic_window_snapshots
    where kind='dashboard' and window=? and traffic_class=?`).pluck().get(window, trafficClass));
  return { db, ingest, publish: (at = computedAt) => publish(at), collectedAt, dashboard, volume, detail };
}

test("dashboard windows with the same Moscow bounds use the same measured volume", t => {
  const { ingest, publish, collectedAt, dashboard, volume, detail } = counterWindowFixture(t, "01");
  ingest([volume, detail], collectedAt);
  publish();

  const today = dashboard("today");
  assert.equal(today.totals.observedBytes, 100);
  assert.equal(today.detailCoverage.detailBytes, 12);
  const longer = ["week", "month"].map(window => dashboard(window));
  for (const payload of longer) {
    assert.equal(payload.windowStartUtc, today.windowStartUtc);
    assert.equal(payload.windowEndUtc, today.windowEndUtc);
    assert.equal(payload.detailCoverage.detailBytes, today.detailCoverage.detailBytes);
  }
  assert.deepEqual(longer.map(payload => payload.totals.observedBytes), [100, 100]);
  assert.deepEqual(longer.map(payload => payload.totals.directBytes), [100, 100]);
});

test("a current-day counter replaces matching volume while preserving the previous day in longer windows", t => {
  const { ingest, publish, collectedAt, dashboard, volume, detail } = counterWindowFixture(t, "02");
  ingest([{ ...volume, fact_id: "previous", event_ts_utc: "2026-06-01T08:05:00.000Z",
    bytes: 30, unknown_bytes: 30 }, volume, detail], collectedAt);
  publish();

  const today = dashboard("today");
  assert.equal(today.totals.observedBytes, 100);
  assert.equal(today.dashboardAnalytics.trafficToday.totalBytes, 100);
  const longer = ["week", "month"].map(window => dashboard(window));
  for (const payload of longer) {
    assert.ok(payload.windowStartUtc < today.windowStartUtc);
    assert.equal(payload.detailCoverage.detailBytes, 12);
  }
  assert.deepEqual(longer.map(payload => payload.totals.observedBytes), [130, 130]);
  assert.deepEqual(longer.map(payload => payload.totals.directBytes), [100, 100]);
  assert.deepEqual(longer.map(payload => payload.totals.unknownBytes), [30, 30]);
});

test("closed-day counter selection survives midnight, raw eviction and a new channel", t => {
  const { db, ingest, publish, collectedAt, dashboard, volume, detail } = counterWindowFixture(t, "01");
  const cloud = { ...volume, fact_id: "cloud", traffic_class: "personal_cloud", bytes: 17, unknown_bytes: 17 };
  const remote = { ...volume, fact_id: "remote", channel: "Channel anyT", bytes: 8, unknown_bytes: 8 };
  ingest([volume, cloud, detail], collectedAt);
  publish();
  assert.equal(dashboard("today").totals.observedBytes, 100);
  assert.equal(dashboard("today", "personal_cloud").totals.observedBytes, 17);
  db.prepare("delete from normalized_devices where snapshot_type='traffic_summary'").run();

  const eventTs = "2026-06-02T08:05:00.000Z";
  const next = "2026-06-02T09:00:00.000Z";
  ingest([{ ...volume, fact_id: "next", event_ts_utc: eventTs, bytes: 30, unknown_bytes: 30 }], eventTs);
  publish(next);
  assert.equal(dashboard("today").totals.observedBytes, 30);
  for (const window of ["week", "month"]) {
    const payload = dashboard(window);
    assert.equal(payload.totals.observedBytes, 130, window);
    assert.equal(payload.totals.directBytes, 100, window);
    assert.equal(payload.dashboardAnalytics.trafficToday.totalBytes, 30, window);
    assert.equal(payload.dashboardAnalytics.topClients[0].bytes, 130, window);
    assert.equal(payload.detailCoverage.detailBytes, 12, window);
    assert.equal(dashboard(window, "personal_cloud").totals.observedBytes, 17, window);
  }

  ingest([{ ...remote, event_ts_utc: eventTs }], eventTs);
  publish(next);
  assert.equal(dashboard("today").totals.observedBytes, 38);
  assert.equal(dashboard("week").totals.observedBytes, 138);
  publish(next);
  assert.equal(dashboard("month").totals.observedBytes, 138);

  insertNormalizedSnapshot(db, {
    type: "traffic_summary", collectedAt: "2026-06-02T08:30:00.000Z", command: "fixture", file: "fixture",
    payload: { devices: [{ id: volume.client_key, ip: volume.client_ip, label: volume.client_label,
      channel: volume.channel, total_bytes: 40, direct_bytes: 40, evidence: ["lan-device-counters.tsv"] }] },
  });
  publish(next);
  assert.equal(dashboard("today").totals.observedBytes, 48);
  assert.equal(dashboard("week").totals.observedBytes, 148);
});

test("daily selection combines distinct source deltas and rolls back an invalid replacement", t => {
  const { db } = fixture(t);
  const next = "2026-03-16T21:15:00.000Z";
  const delta = {
    client_key: "fixture", client_label: "Fixture", channel: sample.channel, confidence: "exact",
    bytes: 42, via_vps_bytes: 0, direct_bytes: 42, unknown_bytes: 0, flows: 1, last_seen: late,
  };
  const read = () => db.prepare(`select day_msk_key, bytes, via_vps_bytes, direct_bytes, last_seen_utc
    from client_counter_daily order by day_start_utc`).all();
  const first = { ...delta, last_seen: early, direct_bytes: 0, via_vps_bytes: 42 };
  recordDailyCounterVolumes(db, now, [delta, first]);
  const expected = [{ day_msk_key: "2026-03-16", bytes: 84, via_vps_bytes: 42, direct_bytes: 42, last_seen_utc: late }];
  assert.deepEqual(read(), expected);
  recordDailyCounterVolumes(db, now, [first, delta]);
  assert.deepEqual(read(), expected);
  assert.throws(() => recordDailyCounterVolumes(db, now, [delta, { ...delta, bytes: 99 }]), /CHECK/);
  assert.deepEqual(read(), expected);
  recordDailyCounterVolumes(db, next, [{ ...delta, last_seen: "2026-03-17T00:05:00+03:00" }]);
  assert.equal(read()[1].day_msk_key, "2026-03-17");
  recordDailyCounterVolumes(db, next, []);
  assert.deepEqual(read(), expected);
});

test("an unscoped summary at identical period boundaries stays a today-only fallback", t => {
  const { db, publish } = fixture(t);
  insertNormalizedSnapshot(db, {
    type: "traffic_summary", collectedAt: "2026-06-01T08:00:00.000Z", command: "fixture", file: "fixture",
    payload: { totals: { client_observed_bytes: 100, direct_bytes: 100 } },
  });
  publish("2026-06-01T09:00:00.000Z");
  const rows = db.prepare(`select window, traffic_class, payload_json from traffic_window_snapshots
    where kind='dashboard'`).all();
  for (const { window, traffic_class: trafficClass, payload_json: json } of rows) {
    const payload = JSON.parse(json);
    assert.equal(payload.totals.observedBytes, window === "today" && trafficClass === "all" ? 100 : 0);
    assert.deepEqual(payload.devices, []);
  }
});

test("reference-only changes preserve the bucket while refreshing raw evidence", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  const withLine = line => ({ ...sample, evidence_json: { sample: { raw_refs: [{ line }] } } });
  ingest([withLine(1), later]);
  assert.equal(publish().reusedBuckets, 0);
  const time = "2026-03-16T13:30:00.000Z";
  const id = ingest([withLine(900)], time);
  assert.equal(publish(time).reusedBuckets, 2);
  assert.equal(total(), 57);
  const proof = db.prepare("select snapshot_id, evidence_json from traffic_facts where fact_id='one'").get();
  assert.equal(proof.snapshot_id, id);
  assert.equal(JSON.parse(proof.evidence_json).evidence_json.sample.raw_refs[0].line, 900);
  assert.equal(db.prepare("select distinct updated_at_utc from client_traffic_5min").pluck().get(), now);
  compare(time);
});

test("late route and application corrections outside the rolling horizon keep the byte total", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  const direct = { ...sample, route: "Direct", direct_bytes: 42, unknown_bytes: 0 };
  ingest([direct]);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(db.prepare("select sum(direct_bytes) from client_traffic_5min").pluck().get(), 42);
  ingest([{ ...direct, dns_status: "approximate_ts", dns_link_confidence: "medium", dns_qname: "service.invalid" }]);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 57);
  assert.equal(db.prepare("select count(*) from client_destination_traffic_5min where app_evidence_json like '%dns_linked%'").pluck().get(), 1);
  compare();
});

for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
  test(`replay detects corruption and missing rows in ${table}`, t => {
    const { db, ingest, publish, total, compare } = fixture(t);
    ingest([sample, later]);
    publish();
    for (const action of ["update " + table + " set bytes=100", "delete from " + table]) {
      db.prepare(action + " where bucket_start_utc=?").run(early);
      assert.equal(publish().reusedBuckets, 1);
      assert.equal(db.prepare(`select sum(bytes) from ${table}`).pluck().get(), 57);
      assert.equal(total(), 57);
    }
    compare();
  });
}

test("failed publication restores both the previous replay marker and data", t => {
  const { db, ingest, publish, total, read, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  const before = read();
  const marker = db.prepare("select detail_json from aggregate_state where model='client_traffic_inputs'").pluck();
  const state = marker.get();
  ingest([{ ...later, bytes: 21, unknown_bytes: 21 }]);
  db.exec("create trigger fail_publish before insert on traffic_window_snapshots begin select raise(abort,'fixture failure'); end");
  assert.throws(() => publish(), /fixture failure/);
  assert.equal(marker.get(), state);
  assert.equal(total(), 57);
  assert.deepEqual(read(), before);
  db.exec("drop trigger fail_publish");
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 63);
  compare();
});

test("replay invalidates a flow covered by a late counter and drops a disappeared bucket", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  ingest([{ ...later, fact_id: "counter", destination_kind: "unattributed_counter", destination: "",
    evidence_level: "counter", event_ts_utc: "2026-03-16T12:30:00.000Z", bytes: 50, unknown_bytes: 50,
    interval_start_utc: "2026-03-16T12:00:00.000Z", interval_end_utc: "2026-03-16T12:30:00.000Z" }]);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 92);
  assert.equal(db.prepare("select sum(bytes) from client_destination_traffic_5min").pluck().get(), 57);
  assert.equal(db.prepare("select sum(bytes) from client_traffic_by_lane where traffic_lane='all' and bucket_granularity='5min'").pluck().get(), 92);
  db.prepare("delete from normalized_flows where event_ts_utc=?").run(late);
  publish();
  assert.equal(db.prepare("select sum(bytes) from client_destination_traffic_5min").pluck().get(), 42);
  compare();
});

test("the new Moscow day keeps prior traffic history and starts a fresh marker", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  db.prepare("delete from normalized_flows").run();
  const next = "2026-03-16T21:06:00.000Z";
  ingest([{ ...later, fact_id: "next", event_ts_utc: "2026-03-16T21:01:00.000Z" }], next);
  assert.equal(publish(next).reusedBuckets, 0);
  assert.equal(total(), 72);
  assert.equal(db.prepare("select count(*) from client_traffic_daily").pluck().get(), 2);
  compare(next);
});

test("the number of prepared writes stays bounded as a v3 report grows", t => {
  const { db, ingest } = fixture(t);
  const prepare = db.prepare.bind(db);
  const writes = new Map();
  t.mock.method(db, "prepare", sql => {
    const table = /insert (?:or (?:ignore|replace) )?into (events|destination_enrichment|decision_candidates)\(/i.exec(sql)?.[1];
    if (table) writes.set(table, (writes.get(table) || 0) + 1);
    return prepare(sql);
  });
  const rows = Array.from({ length: 600 }, (_, i) => ({
    ...sample, fact_id: "id-" + i, destination: `test-${i}.invalid`, bytes: i + 1, unknown_bytes: i + 1,
  }));
  ingest(rows);
  assert.equal(writes.get("events"), 1);
  assert.equal(writes.get("destination_enrichment"), 1);
  assert.equal(writes.get("decision_candidates"), 1);
  for (const table of ["events", "destination_enrichment", "decision_candidates"]) {
    assert.equal(prepare(`select count(*) from ${table}`).pluck().get(), rows.length);
  }
  assert.equal(prepare("select count(distinct client_key) from traffic_facts").pluck().get(), 1);
});

test("removing the last early sample clears its prior contribution", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  publish();
  db.prepare("delete from normalized_flows where event_ts_utc=?").run(early);
  assert.equal(publish().reusedBuckets, 1);
  assert.equal(total(), 15);
  compare();
});

test("replay clears both fine tables when the only current-day fact disappears", t => {
  const { db, ingest, publish, compare } = fixture(t);
  ingest([sample]);
  assert.equal(publish().factCount, 1);
  db.prepare("delete from normalized_flows").run();

  assert.equal(publish().factCount, 0);
  for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
    assert.equal(db.prepare(`select count(*) from ${table}`).pluck().get(), 0);
  }
  compare();
});

test("full replay recovers current-day coverage from the previous marker format", t => {
  const { db, ingest, publish, total } = fixture(t);
  ingest([sample]);
  publish();
  db.prepare(`update aggregate_state set detail_json=json_remove(detail_json, '$.v3_day_start_utc')
    where model='client_traffic_inputs'`).run();
  db.prepare("delete from normalized_flows").run();

  assert.equal(rebuildPreparedWindows(db, now, { incremental: false }).factCount, 0);
  assert.equal(total(), null);
});

for (const [report, facts] of [
  ["an empty v3 report", []],
  ["a v3 report from the previous Moscow day", [{ ...sample, event_ts_utc: "2026-03-15T20:50:00.000Z" }]],
]) {
  test(`an old marker preserves legacy history with ${report}`, t => {
    const { db, ingest, publish, total } = fixture(t);
    const { lastInsertRowid } = db.prepare(`insert into snapshots(type,collected_at,source,path,payload_json)
      values('traffic',?,'test','test','{}')`).run(early);
    db.prepare(`insert into normalized_flows(snapshot_id,snapshot_type,collected_at,
      client,channel,destination,route,confidence,bytes,connections,traffic_class,direct_bytes,raw_json)
      values(?,'traffic',?,'Fixture','Home Wi-Fi/LAN','source.invalid','Direct','exact',42,1,'client',42,'{}')`).run(lastInsertRowid, early);
    ingest(facts, "2026-03-16T12:35:00.000Z");
    db.prepare("delete from normalized_flows where snapshot_type='traffic_facts'").run();
    assert.equal(db.prepare("select count(*) from traffic_facts").pluck().get(), facts.length);
    assert.equal(publish().factCount, 1);
    assert.equal(total(), 42);
    db.prepare(`update aggregate_state set detail_json=json_remove(detail_json, '$.v3_day_start_utc')
      where model='client_traffic_inputs'`).run();
    db.prepare("delete from normalized_flows").run();

    assert.equal(publish().factCount, 0);
    assert.equal(total(), 42);
  });
}

test("a late timestamp correction moves the fact in both fine tables", t => {
  const { db, ingest, publish, compare } = fixture(t);
  ingest([sample]);
  publish();
  ingest([{ ...sample, event_ts_utc: late }]);

  assert.equal(publish().factCount, 1);
  for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
    assert.deepEqual(db.prepare(`select bucket_start_utc, bytes from ${table}`).all(),
      [{ bucket_start_utc: late, bytes: 42 }]);
  }
  compare();
});

test("destination detail remains visible without supplying unmeasured dashboard volume", t => {
  const { db, ingest, publish } = fixture(t);
  const detail = { ...sample, traffic_class: "personal_cloud", measurement_role: "detail" };
  const dashboard = trafficClass => JSON.parse(db.prepare(`select payload_json from traffic_window_snapshots
    where kind='dashboard' and window='today' and traffic_class=?`).pluck().get(trafficClass));
  const assertDetail = (trafficClass, volume) => {
    const payload = dashboard(trafficClass);
    assert.equal(payload.totals.observedBytes, volume);
    assert.equal(payload.dashboardAnalytics.trafficToday.totalBytes, volume);
    assert.equal(payload.detailCoverage.detailBytes, 42);
    assert.equal(payload.dashboardAnalytics.topDestinations[0].bytes, 42);
  };
  ingest([detail]);
  publish();
  assert.equal(db.prepare("select count(*) from client_traffic_5min").pluck().get(), 0);
  assertDetail("all", 0);
  assertDetail("personal_cloud", 0);

  ingest([{ ...later, destination: "", destination_kind: "unattributed_counter", evidence_level: "counter",
    bytes: 100, unknown_bytes: 100, interval_start_utc: "2026-03-16T02:00:00.000Z", interval_end_utc: late }]);
  publish();
  assertDetail("all", 100);
  assertDetail("personal_cloud", 0);
});

test("prepared activity uses the latest bucket across hourly and fine rows", t => {
  const { db, ingest, publish } = fixture(t);
  ingest([sample, later]);
  publish();
  const payload = JSON.parse(db.prepare(`select payload_json from traffic_window_snapshots
    where kind='dashboard' and window='today' and traffic_class='all'`).pluck().get());
  assert.equal(payload.devices[0].last_seen, late);
  assert.equal(payload.flows.find(row => row.destination === sample.destination).last_seen, late);
});

test("a legacy connection share remains until an independent counter supersedes it", t => {
  const { ingest, publish, total, compare } = fixture(t);
  ingest([{ ...sample, allocation_basis: "home_reality_connection_share", sample_id: "part" }]);
  publish();
  assert.equal(total(), 42);
  ingest([{ ...later, destination_kind: "unattributed_counter", sample_id: "part" }]);
  publish();
  assert.equal(total(), 15);
  compare();
});

test("an exception during projection closes the cursor and allows the next collection", t => {
  const { db, ingest, publish, total, compare } = fixture(t);
  ingest([sample, later]);
  const prepare = db.prepare.bind(db);
  const mock = t.mock.method(db, "prepare", sql => {
    const stmt = prepare(sql);
    if (/select rowid, \*, case .* as aggregate_time\s+from normalized_flows/i.test(sql)) {
      const read = stmt.iterate.bind(stmt);
      stmt.iterate = function* (...args) {
        for (const row of read(...args)) {
          Object.defineProperty(row, "raw_json", { get() { throw new Error("projection fixture"); } });
          yield row;
        }
      };
    }
    return stmt;
  });
  assert.throws(() => publish(), /projection fixture/);
  assert.equal(db.inTransaction, false);
  mock.mock.restore();
  ingest([{ ...later, bytes: 19, unknown_bytes: 19 }]);
  publish();
  assert.equal(total(), 61);
  compare();
});
