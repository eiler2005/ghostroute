import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const app = path.resolve(import.meta.dirname, "..");
const fixture = path.resolve(app, "../data/gui-test");
assert.ok(fs.existsSync(path.join(fixture, "ghostroute.db")), "Run npm run seed:gui first");
assert.ok(!fs.lstatSync(fixture).isSymbolicLink(), "Expected an isolated fixture directory");
Object.assign(process.env, {
  GHOSTROUTE_CONSOLE_DATA_DIR: fixture,
  GHOSTROUTE_CONSOLE_REPO_ROOT: fixture,
  GHOSTROUTE_ALARM_STATE_MODE: "file",
  GHOSTROUTE_COLLECTOR_MODE: "disabled",
});

// Node strips TS types. Resolve local TS imports as the app bundler would,
// without starting Next, transpiling page components or replacing selectors.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@/")) specifier = pathToFileURL(path.resolve(app, "src", specifier.slice(2))).href;
    if (context.parentURL?.endsWith(".ts") && (specifier.startsWith(".") || specifier.startsWith("file:")) && !path.extname(specifier)) {
      specifier += ".ts";
    }
    return next(specifier, context);
  },
});
const data = await import("../src/lib/server/selectors.ts");
const { dashboardView } = await import("../src/lib/server/selectors/dashboard-view.ts");
const { appEvidence } = await import("../src/lib/server/selectors/apps.ts");
const { channelOverview } = await import("../src/lib/server/selectors/channels.ts");
const { dnsInterestTrafficClass } = await import("../src/lib/traffic-window.mjs");

for (const trafficClass of ["all", "client", "personal_cloud", "service_background", "unclassified"]) {
  const today = data.buildDashboardModel({ period: "today", trafficClass });
  for (const period of ["today", "week", "month"]) {
    const filters = { period, trafficClass };
    const scope = period + "/" + trafficClass;
    const { model, todayPoints, detailCoverage, flowAttribution, topDestinations, topApps } = dashboardView(filters);
    const { detailBytes, destinationBytes, appBytes } = detailCoverage;
    if (detailBytes > 0) {
      assert.equal(flowAttribution.sampledBytes, detailBytes, scope);
      assert.equal(flowAttribution.appOnlyBytes + flowAttribution.namedAppBytes, appBytes, scope);
      assert.equal(flowAttribution.unnamedBytes + destinationBytes, detailBytes, scope);
      assert.equal(flowAttribution.neitherBytes + flowAttribution.appOnlyBytes, flowAttribution.unnamedBytes, scope);
      assert.equal(flowAttribution.namedAppShare, destinationBytes ? flowAttribution.namedAppBytes / destinationBytes : null, scope);
    } else assert.equal(flowAttribution, null, scope);
    for (const [rows, matched] of [[topDestinations, destinationBytes], [topApps, appBytes]]) {
      const shown = rows.reduce((sum, row) => sum + row.bytes, 0);
      assert.ok(shown <= matched && matched <= detailBytes, scope + " full-window attribution");
      for (const row of rows) assert.equal(row.sharePct, 100 * row.bytes / detailBytes);
    }
    const { observedBytes, viaVpsBytes, directBytes, unknownBytes } = model.totals;
    for (const n of [observedBytes, viaVpsBytes, directBytes, unknownBytes]) assert.ok(Number.isFinite(n) && n >= 0, scope);
    assert.equal(observedBytes, viaVpsBytes + directBytes + unknownBytes, scope + " split");
    assert.deepEqual(model.dashboardAnalytics.trafficToday, today.dashboardAnalytics.trafficToday, scope + " daily chart");
    assert.deepEqual(todayPoints, today.dashboardAnalytics.trafficToday.points, scope + " rendered points");
    for (const peer of [data.buildBudgetModel(filters), data.buildReportModel(filters)]) {
      for (const field of ["observedBytes", "viaVpsBytes", "directBytes", "unknownBytes"]) {
        assert.equal(peer.totals[field], model.totals[field], scope + " " + field);
      }
    }
    if (trafficClass === "all" || trafficClass === "client") {
      const inventory = data.listClientInventory({ filters, pageSize: 100 });
      assert.equal(inventory.totalPages, 1, "Fixture must fit the inventory check");
      assert.equal(inventory.rows.reduce((sum, row) => sum + row.total_bytes, 0), observedBytes, scope + " client sum");
    }
  }
}

const filters = { period: "today", trafficClass: "all" };
const overview = channelOverview(filters, {});
assert.ok(overview.traffic.length > 0);
for (const row of overview.traffic) {
  const clients = overview.clients.filter(client => client.channel === row.channel);
  assert.equal(clients.reduce((sum, client) => sum + client.bytes, 0), row.bytes, "channel reconciliation");
}
const devices = appEvidence(filters, 1, 25, false).appDeviceRows;
assert.ok(devices.length > 1, "Need more than one device to test attribution");
for (const device of devices) {
  const query = { ...filters, client: device.id };
  const full = appEvidence(query, 1, 100, false);
  const small = appEvidence(query, 1, 1, false);
  assert.equal(full.selectedClientId, device.id);
  assert.equal(full.totalBytes, small.totalBytes, "Changing the page size must not change the app evidence total");
  assert.equal(full.exceedsMeasured, small.exceedsMeasured);
  assert.equal(full.namedBytes, small.namedBytes);
  assert.equal(full.namedBytes + full.unassignedBytes, full.totalBytes);
  assert.ok(full.namedBytes >= 0 && full.unassignedBytes >= 0);
  assert.ok(full.dnsRows.every(row => dnsInterestTrafficClass(row) !== "service_background"));
  assert.deepEqual(full.dnsRows, small.dnsRows);
  assert.equal(full.totalBytes, full.apps.rows.reduce((sum, row) => sum + (row.bytes ?? row.total_bytes), 0));
}
for (const absent of [{ search: "fixture-no-matching-client" }, { client: "fixture-no-such-id" }]) {
  const empty = appEvidence({ ...filters, ...absent }, 1, 10, true);
  assert.equal(empty.selectedClientId, "");
  assert.equal(empty.apps.total, 0, "Empty selection leaked other clients' application data");
  assert.equal(empty.dnsRows.length, 0);
}
console.log("15 period/class combinations, channel totals and app evidence passed");
