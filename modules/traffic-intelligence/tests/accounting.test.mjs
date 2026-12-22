import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInventoryNetworkHints, deviceCounterRowsForWindow, resolveOperatorClient } from "../lib/accounting/ledger.mjs";
import { loadDeviceAttributions } from "../lib/accounting/device-attribution.mjs";
import { DatabaseSync } from "node:sqlite";
import { NETWORK_BOUNDARY_TABLE, recordNetworkBoundary, networkBoundary, networkOverview } from "../lib/accounting/network-boundary.mjs";
import { preparedEvidenceRankings, destinationAttributionCoverage, readDashboardSnapshot } from "../lib/accounting/dashboard-analytics.mjs";

const GiB = 2 ** 30;

test("an ingress profile proves only its own traffic on a shared or reassigned address", t => {
  const dir = mkdtempSync(join(tmpdir(), "client-scope-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const ip = "192.0.2.17", fixed = "192.0.2.18", mac = "02:00:00:00:00:19";
  writeFileSync(join(dir, "device-attribution.json"), JSON.stringify({ clients: {
    remote: { label: "Remote" }, local: { label: "Local", ip_aliases: [fixed], mac_aliases: [mac] },
  } }));
  const registry = loadDeviceAttributions(dir);
  db.exec("create table device_inventory(device_key, label, ip, hostname, mac, aliases_json, profile, channel, evidence_json)");
  const insert = db.prepare("insert into device_inventory values ('remote','Remote',?,'','','[]','remote',?,?)");
  const profile = { client_key: "remote", client_ip: ip, channel: "A/Home Reality", identity_confidence: "profile" };
  insert.run(ip, profile.channel, JSON.stringify(profile));
  insert.run(fixed, profile.channel, JSON.stringify({ ...profile, client_ip: fixed }));
  const hints = buildInventoryNetworkHints(db, registry);
  const resolve = raw => resolveOperatorClient({ ...raw, raw }, registry, hints);
  const lan = { client_key: ip, client_ip: ip, channel: "Home Wi-Fi/LAN" };
  assert.equal(resolve(lan).client_key, ip);
  assert.equal(resolve(lan).registered, false);
  assert.equal(resolve(profile).client_key, "remote");
  assert.equal(resolve({ ...lan, client_ip: fixed, client_key: fixed }).client_key, "local");
  assert.equal(resolve({ ...lan, mac }).client_key, "local");
  assert.equal(hints.has(ip), false);
});
const now = new Date("2026-12-20T15:00:00+03:00");
const wan = (to, total, rx, tx) => ({
  source: { command: "traffic-summary", period: "today" },
  network_boundary: {
    internet: { status: "observed", from: "2026-12-20T03:00:00+03:00", to, total_bytes: total, rx_bytes: rx, tx_bytes: tx },
  },
});

test("WAN keeps the latest revision when a late stale replay arrives without a local observation", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(NETWORK_BOUNDARY_TABLE);
  recordNetworkBoundary(db, "2026-12-20T12:00:00+03:00", wan("2026-12-20T11:55:00+03:00", 20 * GiB, 12 * GiB, 8 * GiB));
  recordNetworkBoundary(db, "2026-12-20T14:50:00+03:00", wan("2026-12-20T14:45:00+03:00", 32 * GiB, 20 * GiB, 12 * GiB));
  recordNetworkBoundary(db, "2026-12-20T14:58:00+03:00", wan("2026-12-20T11:55:00+03:00", 20 * GiB, 12 * GiB, 8 * GiB));
  const view = networkBoundary(db, "today", now);
  assert.equal(view.internet.total_bytes, 32 * GiB);
  assert.equal(view.internet.rx_bytes, 20 * GiB);
  assert.equal(view.internet.tx_bytes, 12 * GiB);
  assert.equal(view.internet.from, "2026-12-20T00:00:00.000Z");
  assert.equal(view.internet.to, "2026-12-20T11:45:00.000Z");
  assert.equal(view.local.status, "unavailable");
  assert.equal(view.local.total_bytes, null);
  assert.equal(view.local.rx_bytes, null);
  assert.equal(view.local.tx_bytes, null);
});

test("attribution coverage is 60% of flow detail regardless of the separate 4 GiB client counter", () => {
  const rows = [
    { destination: "cdn.example.invalid", bytes: 6 * GiB, client: "client-a" },
    { destination: "203.0.113.7", bytes: 4 * GiB, client: "client-b" },
  ];
  const prepared = preparedEvidenceRankings(rows, 10 * GiB);
  assert.equal(prepared.detailCoverage.detailBytes, 10 * GiB);
  assert.equal(prepared.detailCoverage.destinationBytes, 6 * GiB);
  assert.equal(prepared.topDestinations.length, 1);
  assert.equal(prepared.topDestinations[0].bytes, 6 * GiB);
  const clientCounterBytes = 4 * GiB;
  const legacy = {
    totals: { observedBytes: clientCounterBytes },
    detailCoverage: prepared.detailCoverage,
    destinationAttributionCoverage: { denominator: "observed_client", coverage_pct: 250 },
    dashboardAnalytics: { trafficReconciliation: { destinationEvidenceBytes: 123 } },
  };
  const migrated = readDashboardSnapshot(legacy);
  const coverage = migrated.destinationAttributionCoverage;
  assert.equal(legacy.destinationAttributionCoverage.coverage_pct, 250);
  assert.equal(legacy.dashboardAnalytics.trafficReconciliation.destinationEvidenceBytes, 123);
  assert.equal(migrated.dashboardAnalytics.trafficReconciliation.destinationEvidenceBytes, 10 * GiB);
  assert.equal(migrated.totals.observedBytes, 4 * GiB);
  assert.equal(readDashboardSnapshot(migrated), migrated);
  const missing = readDashboardSnapshot({ ...legacy, detailCoverage: undefined });
  assert.equal(missing.destinationAttributionCoverage, null);
  assert.equal(missing.dashboardAnalytics.trafficReconciliation.destinationEvidenceBytes, null);
  assert.deepEqual(coverage, {
    observed_bytes: 10 * GiB,
    attributed_bytes: 6 * GiB,
    unattributed_bytes: 4 * GiB,
    coverage_pct: 60,
    denominator: "flow_detail",
  });
  assert.equal(destinationAttributionCoverage({ detailBytes: clientCounterBytes, destinationBytes: 6 * GiB }), null);
});

test('absent detail, a zero denominator and unlabelled traffic stay distinct',()=>{
 assert.deepEqual(destinationAttributionCoverage({detailBytes:0,destinationBytes:0}),{
  observed_bytes:0, attributed_bytes:0, unattributed_bytes:0, coverage_pct:null, denominator:'flow_detail',
 });
 assert.equal(destinationAttributionCoverage({detailBytes:100,destinationBytes:0}).coverage_pct,0);
 assert.equal(destinationAttributionCoverage({detailBytes:100,destinationBytes:100}).coverage_pct,100);
 for (const bad of [undefined, {}, {detailBytes:1,destinationBytes:2}, {detailBytes:'10',destinationBytes:5},
  {detailBytes:1,destinationBytes:-1}, {detailBytes:1.5,destinationBytes:1}]) {
  assert.equal(destinationAttributionCoverage(bad),null);
 }
});

function counterFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "device-counter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = loadDeviceAttributions(dir);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`create table normalized_devices (snapshot_id text, snapshot_type text, collected_at text,
    device_id text, label text, ip text, hostname text, mac text, route text, confidence text,
    total_bytes integer, via_vps_bytes integer, direct_bytes integer, raw_json text, channel text)`);
  const insert = db.prepare(`insert into normalized_devices
    (snapshot_id, snapshot_type, collected_at, device_id, label, ip, hostname, mac, route, confidence,
     total_bytes, via_vps_bytes, direct_bytes, raw_json, channel)
    values (?, ?, ?, null, 'lan-host-01', '127.0.0.1', null, null, null, 'exact', ?, ?, ?, '{}', 'LAN')`);
  const read = () => deviceCounterRowsForWindow(db, "today", "2026-03-16T12:00:00Z", registry);
  const add = (time, bytes, via = 0, direct = 0, kind = "traffic_summary") =>
    insert.run(time, kind, time, bytes, via, direct);
  return { read, add };
}

test("device counter deltas drop replays and ignore non-summary snapshots", t => {
  const { read, add } = counterFixture(t);
  add("2026-03-16T08:00:00Z", 100, 60, 30);
  add("2026-03-16T08:30:00Z", 100, 60, 30);
  add("2026-03-16T08:45:00Z", 10, 5, 5, "traffic_facts");
  add("2026-03-16T09:00:00Z", 160, 100, 40);
  const rows = read();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.client_key, "127.0.0.1");
  assert.equal(row.client_label, "Unknown LAN device");
  assert.equal(row.accounting_source, "device_counter_delta");
  assert.equal(row.total_bytes, 160);
  assert.equal(row.via_vps_bytes, 100);
  assert.equal(row.direct_bytes, 40);
  assert.equal(row.unknown_bytes, 20);
  assert.equal(row.flows, 2);
  assert.equal(row.volume_intervals.length, 2);
  assert.deepEqual(row.volume_intervals.map(i => i.bytes), [100, 60]);
  assert.deepEqual(row.volume_intervals.map(i => i.via_vps_bytes), [60, 40]);
  assert.deepEqual(row.volume_intervals.map(i => i.direct_bytes), [30, 10]);
  assert.deepEqual(row.volume_intervals.map(i => i.unknown_bytes), [10, 10]);
});

test("unprofiled ingress only accompanies its matching daily WAN summary and cannot change totals", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(NETWORK_BOUNDARY_TABLE);
  db.exec("create table snapshots (type text, collected_at text, payload_json text)");
  const at = "2026-12-20T14:45:00+03:00";
  const sample = wan(at, 32 * GiB, 20 * GiB, 12 * GiB);
  recordNetworkBoundary(db, at, sample);
  const daily = () => networkOverview(db, "today", now);
  const save = db.prepare("insert into snapshots values ('traffic_summary', ?, ?)");
  const update = db.prepare("update snapshots set payload_json=?");
  assert.equal(daily().unprofiledIngressBytes, null);
  sample.totals = { client_observed_bytes: 4 * GiB, unprofiled_home_reality_bytes: 2 * GiB };
  save.run(at, JSON.stringify(sample));
  const result = daily();
  assert.equal(result.unprofiledIngressBytes, 2 * GiB);
  // Later revision, same WAN endpoint, earlier lexicographic clock value.
  save.run("2026-12-20T11:46:00.000Z", JSON.stringify({
    ...sample, totals: { unprofiled_home_reality_bytes: GiB },
  }));
  assert.equal(daily().unprofiledIngressBytes, GiB);
  assert.equal(daily().internet.total_bytes, 32 * GiB);
  assert.equal(result.internet.total_bytes, 32 * GiB);
  assert.equal(networkOverview(db, "month", now).unprofiledIngressBytes, null);
  sample.totals.unprofiled_home_reality_bytes = 0;
  update.run(JSON.stringify(sample));
  assert.equal(daily().unprofiledIngressBytes, 0);
  sample.totals.unprofiled_home_reality_bytes = -1;
  update.run(JSON.stringify(sample));
  assert.equal(daily().unprofiledIngressBytes, null);
  sample.totals.unprofiled_home_reality_bytes = 2 * GiB;
  sample.network_boundary.internet.to = "2026-12-20T14:35:00+03:00";
  update.run(JSON.stringify(sample));
  assert.equal(daily().unprofiledIngressBytes, null);
  update.run("truncated");
  assert.equal(daily().internet.total_bytes, 32 * GiB);
  assert.equal(daily().unprofiledIngressBytes, null);
});

test("an older daily total replayed between two fresh reports cannot recharge bytes", t => {
  const { read, add } = counterFixture(t);
  add("2026-03-16T08:00:00Z", 1000, 400, 500);
  add("2026-03-16T08:05:00Z", 900, 400, 400);
  add("2026-03-16T08:10:00Z", 1100, 400, 600);
  const [row] = read();
  assert.equal(row.bytes, 1100);
  assert.deepEqual(row.volume_intervals.map(r => r.bytes), [1000, 100]);
  assert.equal(row.direct_bytes, 600);
});

test("yesterday in local time and the exclusive upper bound do not leak into today", t => {
  const { read, add } = counterFixture(t);
  add("2026-03-15T23:59:59+03:00", 1800);
  add("2026-03-16T00:00:00+03:00", 25);
  add("2026-03-16T14:00:00+03:00", 80);
  add("2026-03-16T12:00:00.000Z", 200);
  add("2026-03-16T10:01:00-03:00", 300);
  const [row] = read();
  assert.equal(row.bytes, 80);
  assert.deepEqual(row.volume_intervals.map(r => r.bytes), [25, 55]);
});

test("a category correction cannot turn previously counted bytes into extra route volume", t => {
  const { read, add } = counterFixture(t);
  add("2026-03-16T08:00:00Z", 100, 40, 30);
  add("2026-03-16T08:30:00Z", 110, 75, 0);
  const [row] = read();
  assert.equal(row.bytes, 110);
  assert.equal(row.unknown_bytes, 40);
  assert.equal(row.via_vps_bytes + row.direct_bytes + row.unknown_bytes, row.bytes);
});
