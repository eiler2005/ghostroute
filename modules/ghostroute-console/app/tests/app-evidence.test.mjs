import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureConsoleSchema, normalizeSnapshot, rebuildPreparedWindows } from "../scripts/lib/normalize.mjs";
import { assertTrafficVolumeContract } from "../scripts/lib/traffic-volume-contract.mjs";
import { channelAppEvidence } from "../src/lib/channel-traffic.mjs";
import { clientUsage } from "../src/lib/client-usage.mjs";
import { APP_EVIDENCE_TABLES } from "../src/lib/app-evidence.mjs";

test("upgrading the destination rollups preserves history and accepts old writers", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureConsoleSchema(db);
  for (const table of APP_EVIDENCE_TABLES) db.exec(`alter table ${table} drop column app_evidence_json`);
  const legacy = db.prepare(`insert into client_destination_traffic_5min
      (bucket_start_utc,bucket_msk_key,destination_key,bytes) values (?,?,?,100)`);
  legacy.run("2026-03-16T08:55:00.000Z","2026-03-16T11:55","old.invalid");
  ensureConsoleSchema(db);
  legacy.run("2026-03-16T09:00:00.000Z","2026-03-16T12:00","another.invalid");
  assert.deepEqual(db.prepare("select bytes,app_evidence_json from client_destination_traffic_5min").all(),
    [{bytes:100,app_evidence_json:""}, {bytes:100,app_evidence_json:""}]);
});

test("a shared IP has disjoint app-only, host and unknown bytes in every rollup and client view", async t => {
  const root = mkdtempSync(join(tmpdir(), "console-app-"));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const now = "2026-03-16T10:01:00.000Z";
  t.mock.timers.enable({apis:["Date"], now:Date.parse(now)});
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
    },
  });
  const { getDb } = await import("../src/lib/server/store.ts");
  const { listClientSiteEvidence, listAppFamilyRows } = await import("../src/lib/server/selectors.ts");
  hooks.deregister();
  const db = getDb();
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const at = "2026-03-16T09:59:55.000Z";
  const ip = "198.51.100.10";
  const client = "192.0.2.7";
  const host = "a.googlevideo.com";
  function flow(id, bytes, extra={}) {
    return {fact_id:id, sample_id:id, client_key:client, client_ip:client, channel:"Home Wi-Fi/LAN",
      event_ts_utc:at, measurement_role:"volume", evidence_level:"flow_sample", allocation_basis:"observed_delta",
      traffic_class:"client", route:"Direct", confidence:"observed", protocol:"tcp", destination:ip,
      destination_ip:ip, destination_port:"443", destination_kind:"ip", destination_confidence:"ip_only",
      dns_status:"no_match", dns_link_confidence:"no_dns_match", connections:1,
      bytes, bytes_up:0, bytes_down:bytes, direct_bytes:bytes, via_vps_bytes:0, unknown_bytes:0, ...extra};
  }
  const shared = domains => ({dns_status:"shared", dns_link_confidence:"low", dns_candidate_domains:domains});
  const facts = [
    flow("youtube", 100, shared([host, "b.googlevideo.com"])),
    flow("zoom", 200, shared(["zoom.us", "media.zoom.com"])),
    flow("mixed", 300, shared([host, "zoom.us"])),
    flow("unknown", 400),
    flow("host", 500, {destination:host, connection_host:host, destination_kind:"domain", destination_confidence:"connection_host"}),
    flow("dns", 350, {destination:host, dns_qname:host, destination_kind:"domain", dns_status:"exact",
      dns_link_confidence:"high", dns_link_id:"fresh", dns_answer_ip:ip, dns_ts_source:"source_seconds"}),
    flow("pinned", 250, {destination:host, dns_qname:host, destination_kind:"domain", dns_status:"approximate_ts",
      dns_link_confidence:"medium", dns_link_id:"start", dns_answer_ip:ip, dns_ts_source:"source_seconds",
      evidence_json:JSON.stringify({dns_link_type:"connection_start"})}),
    flow("later", 700, {...shared([host, "b.googlevideo.com"]), event_ts_utc:"2026-03-16T10:00:00.000Z"}),
  ];
  normalizeSnapshot(db, 1, "traffic_facts", now, {traffic_facts:facts});
  normalizeSnapshot(db, 2, "traffic_facts", now, {traffic_facts:facts.map(f => flow(f.fact_id, f.bytes, {event_ts_utc:f.event_ts_utc}))});
  assert.equal(db.prepare("select count(*) from normalized_flows").pluck().get(), facts.length);
  assert.equal(db.prepare("select count(*) from traffic_dns_links").pluck().get(), 2);
  rebuildPreparedWindows(db, now);
  assertTrafficVolumeContract(db);
  const channel = channelAppEvidence(db, [{granularity:"5min", start:"2026-03-16T09:00:00.000Z", end:now}],
    [{channel:"Home Wi-Fi/LAN", client}]);
  assert.deepEqual(channel.map(row => [row.app, row.bytes]), [["YouTube",1900],["Zoom",200]]);
  for (const layer of ["5min", "hour", "day", "week", "month"]) {
    const rows = db.prepare("select * from client_destination_by_lane where bucket_granularity=?").all(layer);
    assert.equal(rows.reduce((sum,row) => sum + row.bytes, 0), 2800, layer);
    const parts = rows.flatMap(row => Object.values(JSON.parse(row.app_evidence_json || "{}")));
    assert.equal(parts.reduce((sum,part) => sum + part.bytes, 0), 1750, layer);
  }
  for (const window of ["today", "week", "month"]) {
    const payload = JSON.parse(db.prepare("select payload_json from traffic_window_snapshots where kind='dashboard' and window=? and traffic_class='all'").pluck().get(window));
    assert.equal(payload.totals.observedBytes, 2800, window);
    assert.deepEqual(payload.detailCoverage, {detailBytes:2800, destinationBytes:1100, appBytes:2100}, window);
    const coverage = payload.flowAttribution;
    assert.equal(coverage.namedAppShare, 1, window);
    assert.equal(coverage.appOnlyBytes, 1000, window);
    assert.equal(coverage.neitherBytes, 700, window);
    assert.equal(coverage.hostBytes, 500, window);
    assert.deepEqual(payload.dashboardAnalytics.topDestinations.map(d => [d.label,d.bytes]), [[host,1100]]);
    assert.deepEqual(payload.dashboardAnalytics.topAppFamilies.map(a => [a.app_family,a.bytes,a.sample_domains]), [["YouTube",1900,[host]],["Zoom",200,[]]]);
    const target = {client_key:client,id:client,total_bytes:2800};
    const evidence = listClientSiteEvidence(target, window, {allSites:true});
    const consensus = evidence.find(r => r.app_source === "dns_consensus" && r.app_family === "YouTube");
    assert.equal(consensus.domain, "");
    assert.equal(consensus.factual_bytes, 800);
    assert.equal(consensus.latest, facts.at(-1).event_ts_utc);
    assert.equal(consensus.traffic_role, "client");
    const connection = evidence.find(r => r.app_source === "connection_host");
    assert.equal(connection.factual_bytes, 500);
    assert.equal(connection.dns_qname, "");
    assert.equal(connection.dns_queries, 0);
    const pinned = evidence.find(r => r.app_source === "dns_linked");
    assert.equal(pinned.factual_bytes, 250);
    assert.equal(pinned.dns_qname, host);
    assert.equal(pinned.dns_status, "approximate_ts");
    assert.equal(pinned.dns_link_confidence, "medium");
    assert.equal(pinned.app_confidence, "high");
    const usage = clientUsage(evidence, {view:"domains"});
    assert.equal(usage.appBytes, 2100);
    assert.equal(usage.domainBytes, 1100);
    assert.equal(usage.domainCount, 1);
    assert.equal(usage.rows[0].hostBytes, 500);
    const apps = listAppFamilyRows({clientTarget:target, filters:{period:window}});
    assert.equal(apps.totalBytes, 2800);
    assert.equal(apps.rows.find(r => r.app_family === "YouTube").bytes, 1900);
    assert.equal(apps.rows.find(r => r.app_family === "Zoom").bytes, 200);
  }
});
