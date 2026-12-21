import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureConsoleSchema, normalizeSnapshot, deviceCounterRowsForWindow } from "../scripts/lib/normalize.mjs";
import { loadDeviceAttributions, resolveClient } from "../src/lib/device-attribution.mjs";

test("fact client totals do not become samples in a summary counter stream", () => {
  const db = new Database(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-counter-fixture-"));
  try {
    ensureConsoleSchema(db);
    const device = total => ({id:"fixture", label:"Fixture", channel:"Home Wi-Fi/LAN", total_bytes:total, via_vps_bytes:total, direct_bytes:0});
    fs.writeFileSync(path.join(dir, "device-attribution.json"), JSON.stringify({clients:{fixture:{label:"Fixture", primary_channel:"Home Wi-Fi/LAN"}}}));
    const registry = loadDeviceAttributions(dir);
    normalizeSnapshot(db, 1, "traffic_summary", "2026-11-16T07:00:00.000Z", {devices:[device(1000)]});
    normalizeSnapshot(db, 2, "traffic_facts", "2026-11-16T07:01:00.000Z", {clients:[device(100)], traffic_facts:[]});
    normalizeSnapshot(db, 3, "traffic_summary", "2026-11-16T07:02:00.000Z", {devices:[device(1200)]});
    const rows = deviceCounterRowsForWindow(db, "today", "2026-11-16T08:00:00.000Z", registry);
    assert.equal(rows.reduce((sum, row) => sum + row.bytes, 0), 1200);
  } finally { db.close(); fs.rmSync(dir, {recursive:true, force:true}); }
});

test("reordering LAN report labels cannot restart a counter or assign a neighbour's traffic", () => {
  const db = new Database(":memory:");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "console-sorted-counter-"));
  try {
    ensureConsoleSchema(db);
    const first = "10.0.0.42", second = "10.0.0.27";
    fs.writeFileSync(path.join(tmp, "device-attribution.json"), JSON.stringify({ clients: {
      old: { label: "Other", aliases: ["lan-host-01"] },
      next: { label: "Another", aliases: ["lan-host-02"] },
      verified: { label: "Verified", ip_aliases: [second] },
    } }));
    const registry = loadDeviceAttributions(tmp);
    const sample = (ip, label, total) => ({
      id: ip, ip, label, channel: "Home Wi-Fi/LAN", total_bytes: total, direct_bytes: total,
      via_vps_bytes: 0, evidence: ["lan-device-counters.tsv"],
    });
    const earlier = sample(first, "lan-host-01", 100);
    const later = sample(first, "lan-host-02", 130);
    const other = sample(second, "lan-host-01", 25);
    normalizeSnapshot(db, 1, "traffic_summary", "2026-11-16T07:00:00.000Z", { devices: [earlier] });
    normalizeSnapshot(db, 2, "traffic_summary", "2026-11-16T07:05:00.000Z", { devices: [other, later] });
    const read = () => deviceCounterRowsForWindow(db, "today", "2026-11-16T08:00:00.000Z", registry);
    const rows = read();
    assert.equal(rows.reduce((sum, row) => sum + row.bytes, 0), 155);
    assert.deepEqual(rows.map(row => [row.client_key, row.bytes, row.direct_bytes]).sort(),
      [[first, 130, 130], ["verified", 25, 25]].sort());
    assert.deepEqual(rows.find(row => row.client_key === first).volume_intervals.map(x => x.bytes), [100, 30]);
    assert.deepEqual(read(), rows);
    assert.equal(resolveClient({ ...other, profile: "lan-host-02", aliases: ["lan-host-01"] }, registry).client_key, "verified");
    assert.equal(resolveClient("lan-host-01", registry).client_key, "old");
  } finally { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
