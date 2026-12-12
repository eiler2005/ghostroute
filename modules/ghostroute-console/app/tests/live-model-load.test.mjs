import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Live resolves device history with one registry per batch and retains aliases, channels and current totals", async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "console-live-model-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
  process.env.GHOSTROUTE_CONSOLE_BUILD_COMMIT = "fixture";
  process.env.GHOSTROUTE_CONSOLE_BUILD_AT = "fixture";
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.{1,2}\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
    },
  });
  const { getDb } = await import("../src/lib/server/store.ts");
  const { buildLiveModel } = await import("../src/lib/server/selectors.ts");
  hooks.deregister();
  const db = getDb();
  t.after(() => db.close());
  const registry = join(root, "device-attribution.json");
  fs.writeFileSync(registry, JSON.stringify({ clients: {
    active: { label: "Active device", primary_channel: "Home Wi-Fi/LAN" },
    inactive: { label: "Inactive device" },
  } }));
  const now = "2026-03-01T10:01:00.000Z";
  const save = db.prepare(`insert into traffic_window_snapshots
    (kind,window,traffic_class,window_start_utc,window_end_utc,source_version,computed_at_utc,payload_json)
    values (?,'today','all',?,?,'1',?,?)`);
  save.run("clients", now, now, now, JSON.stringify({ rows: [{
    client_key: "active", client_label: "Active device", total_bytes: 123, direct_bytes: 123, channel: "Home Wi-Fi/LAN",
  }] }));
  save.run("dns_counts", now, now, now, JSON.stringify({ rows: Array.from({ length: 15 }, (_, i) => ({
    client: "active", event_ts: now, domain: "test-" + i + ".example.invalid", count: 1,
  })) }));
  const insert = db.prepare(`insert into normalized_devices
    (snapshot_id,snapshot_type,collected_at,device_id,label,channel,route,confidence,total_bytes,raw_json)
    values (1,'traffic_facts',?,?,?,'Channel B','Direct','observed',99999,'{}')`);
  const stat = fs.statSync;
  let probes = 0;
  t.mock.method(fs, "statSync", (path, ...args) => {
    if (path === registry) probes++;
    return stat(path, ...args);
  });
  const filters = { period: "today", trafficClass: "all" };
  insert.run(now, "active", "History");
  buildLiveModel(filters);
  const singleCost = probes;
  db.transaction(() => {
    for (let i = 1; i < 2000; i++) {
      insert.run(new Date(Date.parse(now) - i * 1000).toISOString(),
        i % 2 ? "active" : "192.0.2.1", i === 1999 ? "Earlier alias" : "History");
    }
  })();
  probes = 0;
  const model = buildLiveModel(filters, [{ id: "latest" }]);
  assert.equal(model.dnsQueries.length, 12);
  assert.deepEqual(model.flows, [{ id: "latest" }]);
  assert.deepEqual(model.devices.map(row => [row.id, row.total_bytes]), [["active", 123]]);
  assert.ok(model.devices[0].aliases.includes("Earlier alias"));
  assert.ok(model.devices[0].channels.includes("Channel B"));
  assert.ok(probes <= singleCost, `registry checks grew from ${singleCost} to ${probes}`);
  const selected = buildLiveModel({ ...filters, search: "Earlier alias", channel: "Channel B" });
  assert.deepEqual(selected.devices.map(row => row.id), ["active"]);
  assert.equal(selected.dnsQueries.length, 0);
});
