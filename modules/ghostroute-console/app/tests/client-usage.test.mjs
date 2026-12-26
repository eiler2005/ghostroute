import test from "node:test";
import { toMskKey, mskWindowBounds } from "../src/lib/time/window.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientUsage } from "../src/lib/client-usage.mjs";

const older = "2026-01-01T04:30:00Z";
const newer = "2026-01-01T05:30:00Z";
function sample(domain, factual_bytes, extra = {}) {
  return {
    domain, factual_bytes, latest: older, app_source: "dns_exact", traffic_role: "client",
    app_family: "Video", attribution_source: "byte_exact", ...extra,
  };
}

test("app-only consensus never creates a domain, and host evidence carries its own bytes", () => {
  const rows = [
    sample("media.example.invalid", 100),
    sample("edge.example.invalid", 40, { app_source: "connection_host", latest: newer }),
    sample("", 60, { app_source: "dns_consensus", url_label: "192.0.2.1" }),
    sample("static.example.invalid", 15, { app_source: "provider_hint" }),
    sample("sync.example.invalid", 7, { traffic_class: "service_background" }),
  ];
  const apps = clientUsage(rows);
  assert.equal(apps.appCount, 1);
  assert.equal(apps.domainCount, 4);
  assert.equal(apps.appBytes, 200);
  assert.equal(apps.domainBytes, 162);
  assert.equal(apps.rows[0].latest, newer);
  assert.equal(apps.rows[0].ambiguousBytes, 60);
  const selected = clientUsage(rows, { family: "Video", recent: true });
  assert.equal(selected.appOnlyBytes, 60);
  assert.deepEqual(selected.rows.map(row => row.label), ["edge.example.invalid", "media.example.invalid"]);
  assert.equal(selected.rows[0].hostBytes, 40);
  assert.equal(clientUsage(rows, { view: "domains" }).rows.at(-1).background, true);
  assert.equal(clientUsage(rows, { family: "Absent" }).total, 0);
});

test("DNS and connection host measurements use a single domain row without losing the source or app scope", () => {
  const rows = [
    sample("cdn.example.invalid", 900, { route: "Direct" }),
    sample("CDN.example.invalid", 40, { app_source: "connection_host", latest: newer, route: "VPS" }),
    sample("cdn.example.invalid", 100, { traffic_class: "service_background" }),
  ];
  const usage = clientUsage(rows, { view: "domains" });
  assert.equal(usage.domainCount, 1);
  assert.equal(usage.rows.length, 1);
  assert.equal(usage.rows[0].bytes, 1040);
  assert.equal(usage.rows[0].hostBytes, 40);
  assert.equal(usage.rows[0].route, "Mixed");
  assert.equal(usage.rows[0].latest, newer);
  assert.equal(clientUsage(rows, { family: "Video" }).rows[0].bytes, 940);
});

test("device totals, DNS queries, inferred and residual amounts cannot become observed app or domain bytes", () => {
  const usage = clientUsage([
    sample("chat.example.invalid", 0, { effective_bytes: 300, dns_queries: 10, inferred_bytes: 300 }),
    sample("music.example.invalid", 200, { attribution_source: "dns_inferred" }),
    sample("residual.example.invalid", 900, { attribution_source: "aggregate_residual", accounting_conflict: true }),
    sample("address.example.invalid", -20),
    sample("192.0.2.2", 140, { app_source: "category_hint" }),
  ]);
  assert.equal(usage.appBytes, 0);
  assert.equal(usage.domainBytes, 0);
  assert.equal(usage.conflict, true);
  assert.deepEqual(usage.rows, []);
});

test("a query finds the complete app by one of its domains and pagination preserves all-page totals", () => {
  const rows = Array.from({ length: 10 }, (_, index) =>
    sample("edge" + index + ".example.invalid", index + 1));
  assert.equal(clientUsage(rows, { query: "EDGE3" }).rows[0].bytes, 55);
  const filtered = clientUsage(rows, { view: "domains", query: "edge3" });
  assert.equal(filtered.domainBytes, 55);
  assert.equal(filtered.rows[0].bytes, 4);
  const result = clientUsage(rows, { view: "domains", page: "80" });
  assert.equal(result.page, 2);
  assert.equal(result.domainBytes, 55);
  assert.deepEqual(result.rows.map(row => row.bytes), [2, 1]);
});

test("a mobile first visit without recognized apps opens domains unless apps are chosen explicitly", () => {
  const rows = [sample("plain.example.invalid", 30, { app_family: "" })];
  const fallback = clientUsage(rows, { fallbackDomains: true });
  assert.equal(fallback.appCount, 0);
  assert.equal(fallback.domainCount, 1);
  assert.equal(fallback.showDomains, true);
  assert.deepEqual(fallback.rows.map(row => row.label), ["plain.example.invalid"]);
  const explicitApps = clientUsage(rows, { fallbackDomains: true, view: "apps" });
  assert.equal(explicitApps.showDomains, false);
  assert.deepEqual(explicitApps.rows, []);
  assert.equal(explicitApps.total, 0);
  assert.equal(clientUsage(rows).showDomains, false);
  assert.equal(clientUsage([], { fallbackDomains: true }).showDomains, false);
  assert.equal(clientUsage([sample("video.example.invalid", 30)], { fallbackDomains: true }).showDomains, false);
  const kept = clientUsage(rows, { fallbackDomains: true, view: "domains", query: "plain", recent: true, page: "9" });
  assert.equal(kept.showDomains, true);
  assert.deepEqual(kept.rows.map(row => row.label), ["plain.example.invalid"]);
  const keptApps = clientUsage(rows, { fallbackDomains: true, view: "apps", query: "plain", recent: true, page: "9" });
  assert.equal(keptApps.showDomains, false);
});

test("the selected client's key owns its bytes even if a different device shares its display label", async t => {
  const root = mkdtempSync(join(tmpdir(), "console-usage-"));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.{1,2}\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts")
        ? specifier + ".ts" : specifier, context);
    },
  });
  const { getDb } = await import("../src/lib/server/store.ts");
  const { selectInventoryRowsForClient } = await import("../src/lib/server/selectors.ts");
  const { clientUsageForDevice, listClientDestinationsByLane, selectedClientValue } = await import("../src/lib/server/selectors/clients.ts");
  hooks.deregister();
  const db = getDb();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await t.test("client links distinguish profiles and reject ambiguous legacy IDs and aliases", () => {
    const first = { id: "shared-id", client_key: "key-one", observed_aliases: ["legacy", "first-only"] };
    const second = { id: "shared-id", client_key: "key-two", observed_aliases: ["legacy"] };
    const other = { id: "key-two", client_key: "other" };
    const rows = [other, first, second];
    assert.deepEqual(selectInventoryRowsForClient(rows, selectedClientValue(second)), [second]);
    assert.deepEqual(selectInventoryRowsForClient(rows, selectedClientValue(first)), [first]);
    assert.deepEqual(selectInventoryRowsForClient(rows, "shared-id"), []);
    assert.deepEqual(selectInventoryRowsForClient(rows, "legacy"), []);
    assert.deepEqual(selectInventoryRowsForClient(rows, "first-only"), [first]);
    assert.deepEqual(selectInventoryRowsForClient([other, first], "shared-id"), [first]);
    assert.deepEqual(selectInventoryRowsForClient(rows, "all"), rows);
  });
  const now = new Date().toISOString();
  await t.test("a counter and prepared profile connections remain separate without reading the raw ledger", () => {
    const groups = [{ domain: "meet.google.com", family: "Google Meet", channel: "Channel anyT",
      route: "VPS", confidence: "observed", traffic_class: "client", latest: now, connections: 17 }];
    const saved = { from: mskWindowBounds("today").startUtc, through: now, profiles: [{ client_key: "profile", groups }] };
    db.prepare(`insert into traffic_window_snapshots(kind, window, traffic_class, window_start_utc,
      window_end_utc, source_version, computed_at_utc, payload_json) values ('profile_activity',
      'today','all',?,?, 'fixture',?,?)`).run(saved.from, now, now, JSON.stringify(saved));
    const profile = { id: "shared", client_key: "profile", channel: "Channel anyT", total_bytes: 987654321 };
    const usage = clientUsageForDevice(profile, { period: "today" }, {});
    assert.equal(usage.profileOnly, true);
    assert.equal(usage.sampledBytes + usage.appBytes + usage.domainBytes, 0);
    assert.equal(usage.activity.rows[0].label, "Google Meet");
    assert.equal(usage.activity.rows[0].connections, 17);
    assert.equal(profile.total_bytes, 987654321);
    assert.equal(clientUsageForDevice({ ...profile, client_key: "Profile" }, {}, {}).activity, null);
    assert.equal(clientUsageForDevice(profile, { route: "Direct" }, {}).activity.connections, 0);
  });
  const bucketKey = toMskKey(now, "5min");
  const write = db.prepare(`insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,client_label,destination_key,bytes,route,last_seen_utc,confidence)
    values ('5min',?,?,?,'Tablet',?,?,?,?,'observed')`);
  write.run(bucketKey, now, "first", "static.example.invalid", 90, "Direct", now);
  write.run(bucketKey, now, "first", "media.example.invalid", 10, "VPS", now);
  write.run(bucketKey, now, "second", "private.example.invalid", 800, "Direct", now);
  write.run(bucketKey, now, "FIRST", "different.example.invalid", 400, "Direct", now);
  const target = { client_key: "first", id: "local-alias", label: "Tablet", total_bytes: 100 };
  const usage = clientUsageForDevice(target, { period: "today" }, { view: "domains" });
  assert.equal(usage.sampledBytes, 100);
  assert.equal(usage.unnamedBytes, 0);
  assert.equal(usage.conflict, false);
  assert.equal(usage.domainBytes, 100);
  assert.equal(usage.rows.length, 2);
  assert.equal(listClientDestinationsByLane(target).length, 2);
  assert.equal(clientUsageForDevice({ id: "absent", label: "Tablet" }, {}, {}).domainBytes, 0);
  const direct = clientUsageForDevice(target, { period: "today", route: "Direct" }, { view: "domains" });
  assert.equal(direct.domainBytes, 90);
  assert.deepEqual(direct.rows.map(row => row.label), ["static.example.invalid"]);

  const insert = db.prepare(`insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,client_label,destination_key,bytes,
      confidence,traffic_class,channel,route,unknown_bytes,flows,app_evidence_json)
    values ('5min',?,?,?,'Tablet',?,?,?,?,'Home Wi-Fi/LAN','Unknown',?,2,?)`);
  function add(key, destination, bytes, confidence = "observed", kind = "client", parts = "") {
    insert.run(bucketKey, now, key, destination, bytes, confidence, kind, bytes, parts);
  }
  await t.test("IP-only traffic can exceed a device counter without creating a domain or app", () => {
    const mib = 1024 ** 2;
    add("ip-only", "198.51.100.70", 70 * mib);
    const device = {id: "ip-only", total_bytes: mib};
    const sample = clientUsageForDevice(device, {}, {});
    assert.equal(sample.sampledBytes, 70 * mib);
    assert.equal(sample.unnamedBytes, 70 * mib);
    assert.equal(sample.conflict, true);
    assert.equal(sample.domainBytes, 0);
    assert.equal(sample.appBytes, 0);
    assert.deepEqual(sample.rows, []);
    for (const total_bytes of [0, undefined, 70 * mib]) {
      const current = clientUsageForDevice({ ...device, total_bytes }, {}, {});
      assert.equal(current.sampledBytes, 70 * mib);
      assert.equal(current.conflict, false);
    }
    for (const filter of [{route:"Unknown"}, {channel:"Home Wi-Fi/LAN"}, {confidence:"observed"}, {trafficClass:"client"}]) {
      const current = clientUsageForDevice(device, filter, {});
      assert.equal(current.sampledBytes, 70 * mib);
      assert.equal(current.conflict, false);
    }
    const empty = clientUsageForDevice(device, { route: "VPS" }, {});
    assert.equal(empty.sampledBytes, 0);
    assert.equal(empty.unnamedBytes, 0);
    assert.equal(empty.conflict, false);
  });

  await t.test("sampled bytes include background transfers and app-only parts exactly once", () => {
    const app = { app_source:"dns_consensus", app_family:"Zoom", traffic_role:"client", app_confidence:"medium" };
    add("mixed", "198.51.100.10", 50, "observed", "client", JSON.stringify({
      zoom: { app, bytes: 30, unknown_bytes: 30, flows: 1, latest: now },
    }));
    add("mixed", "edge.zoom.us", 20, "exact");
    add("mixed", "edge.zoom.us", 10, "observed", "service_background");
    add("mixed", "198.51.100.11", 5, "observed", "service_background");
    add("mixed", "edge.zoom.us", 500, "estimated");
    add("mixed", "198.51.100.12", 500, "estimated");
    add("mixed", "dns.zoom.us", 500, "dns-interest");
    add("mixed", "other.zoom.us", 500, "unknown");
    add("mixed", "Other / uncategorized", 500);
    add("mixed", "Home Reality ingress", 500);
    add("second", "edge.zoom.us", 500);
    const device = {id: "mixed", total_bytes: 80};
    const usage = clientUsageForDevice(device, {}, {});
    assert.equal(usage.sampledBytes, 85);
    assert.equal(usage.unnamedBytes, 55);
    assert.equal(usage.domainBytes, 30);
    assert.equal(usage.appBytes, 50);
    assert.equal(usage.conflict, true);
    assert.deepEqual(usage.rows.map(row => [row.label, row.bytes, row.ambiguousBytes]), [["Zoom", 50, 30]]);
    const filtered = clientUsageForDevice(device, {trafficClass:"client"}, {view:"domains"});
    assert.equal(filtered.sampledBytes, 70);
    assert.equal(filtered.domainBytes, 20);
    assert.equal(filtered.unnamedBytes, 50);
    assert.equal(filtered.conflict, false);
    const search = clientUsageForDevice(device, {}, { family:"Zoom", query:"absent", page:"42" });
    assert.equal(search.sampledBytes, usage.sampledBytes);
    assert.equal(search.appOnlyBytes, 30);
    assert.deepEqual(search.rows, []);
  });
});
