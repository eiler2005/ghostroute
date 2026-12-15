import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { ensureConsoleSchema, insertNormalizedSnapshot, rebuildPreparedWindows } from "../scripts/lib/normalize.mjs";
import { previousDayTail, closingPayload } from "../scripts/lib/day-close.mjs";
import { channelCoverage } from "../scripts/lib/channel-coverage.mjs";

const at = "2026-04-14T20:56:00.000Z";
const start = "2026-04-14T20:51:00.000Z";
const midnight = "2026-04-14T21:00:00.000Z";
const previous = "2026-04-13T21:00:00.000Z";
const now = "2026-04-14T21:06:00.000Z";
const lanes = ["anyT", "Snell", "D", "Amn"];
const sample = { ts: at, start, interval_start_utc: start };

function setup(t) {
  const db = new Database(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "channels-"));
  const old = process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = dir;
  t.after(() => {
    db.close();
    if (old) process.env.GHOSTROUTE_CONSOLE_DATA_DIR = old;
    else delete process.env.GHOSTROUTE_CONSOLE_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const keys = ["home", "lan", ...lanes.map(c => c + "-01")];
  fs.writeFileSync(path.join(dir, "device-attribution.json"), JSON.stringify({
    clients: Object.fromEntries(keys.map(key => [key, { label: key, primary_channel: "Home Wi-Fi/LAN" }]))
  }));
  ensureConsoleSchema(db);
  const fixture = path.join(dir, "evidence.json");
  fs.writeFileSync(fixture, JSON.stringify({
    generated_at: at, source: { command: "traffic-evidence" }, schema_version: 1,
    window: { period: "yesterday", start_ts_utc: previous, end_ts_utc: midnight },
    lan_device_route_deltas: [{ ...sample, client_key: "lan", total_bytes: 500, direct_bytes: 500, sample_id: "lan" }],
    home_reality_samples: [{ ...sample, client_key: "home", total_bytes: 600, sample_id: "home" }],
    isolated_channel_samples: lanes.map((channel, i) => ({ ...sample, channel, sample_id: "counter-" + i,
      bytes_up: 50, bytes_down: 50 + 100 * i, client_key: channel + "-01" })),
    channel_observations: ["B", "C", "M", "A"].map((channel, i) => ({
      channel, ts: at, start, status: "sampled", bytes_up: 2000, bytes_down: 80 + i
    }))
  }));
  const bin = path.resolve(import.meta.dirname, "../../../traffic-observatory/bin/traffic-facts");
  const payload = JSON.parse(execFileSync(bin, ["--json", "yesterday"], {
    env: { ...process.env, GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE: fixture }, encoding: "utf8" }));
  const put = (body, time, type = "traffic_facts") => insertNormalizedSnapshot(db, {
    type, collectedAt: time, file: "", payload: body, command: "fixture"
  });
  return { db, payload, put };
}

function prepared(db, window) {
  return JSON.parse(db.prepare("select payload_json from traffic_window_snapshots where kind='dashboard' and window=? and traffic_class='all'").get(window).payload_json).dashboardAnalytics;
}

test("all channel sources survive v3 and repeated normalization without promoting wire bytes", t => {
  const { db, payload, put } = setup(t);
  put(payload, at);
  put(payload, at);
  rebuildPreparedWindows(db, "2026-04-14T20:59:59.000Z");
  const model = prepared(db, "today");
  const expected = { "Home Wi-Fi/LAN": 500, "A/Home Reality": 600,
    "Channel anyT": 100, "Channel Snell": 200, "Channel D": 300, "Channel Amn": 400 };
  assert.deepEqual(Object.fromEntries(model.channelTraffic.map(row => [row.channel, row.bytes])), expected);
  assert.equal(model.channelCoverage.length, 9);
  assert.equal(model.channelCoverage.find(r => r.channel === "A/Home Reality").transportBytes, 2083);
  for (const [i, name] of ["B", "C", "M"].entries()) {
    const row = model.channelCoverage.find(r => r.channel === "Channel " + name);
    assert.equal(row.bytes, null);
    assert.equal(row.transportBytes, 2080 + i);
  }
  assert.equal(model.trafficToday.totalBytes, 2100);
});

test("Moscow close imports the missing last poll exactly once without replacing today", t => {
  const { db, payload, put } = setup(t);
  assert.equal(previousDayTail(db, now), null);
  const first = { ...payload.traffic_facts[0], fact_id: "already-seen", sample_id: "first", flow_group_key: "first",
    interval_start_utc: "2026-04-14T20:46:00.000Z", interval_end_utc: start, event_ts_utc: start,
    observed_at_utc: start, display_ts_utc: start, event_ts: start, evidence_json: "{}", bytes: 11,
    direct_bytes: 11, via_vps_bytes: 0, unknown_bytes: 0 };
  put({traffic_facts: [first]}, "2026-04-14T20:53:00.000Z");
  rebuildPreparedWindows(db, "2026-04-14T20:54:00.000Z");
  put({traffic_facts: []}, now);
  const tail = previousDayTail(db, now);
  assert.equal(tail.end, midnight);
  assert.equal(previousDayTail(db, now, Date.parse(midnight)), null);
  assert.throws(() => closingPayload(db, tail, { ...payload, window: {} }));
  assert.throws(() => closingPayload(db, tail, { ...payload, traffic_facts: [] }));
  payload.traffic_facts.push(first, { ...first, event_ts_utc: midnight, fact_id: "today" });
  const closing = closingPayload(db, tail, payload);
  assert.equal(closing.traffic_facts.length, 6);
  put(closing, now, "traffic_facts_close");
  assert.equal(previousDayTail(db, now), null);
  assert.equal(closingPayload(db, tail, payload).traffic_facts.length, 0);
  rebuildPreparedWindows(db, now, tail.from);
  assert.equal(prepared(db, "today").channelTraffic.length, 0);
  assert.equal(prepared(db, "week").channelTraffic.reduce((n, r) => n + r.bytes, 0), 2111);
  assert.equal(db.prepare("select count(*) from snapshots where type='traffic_facts'").pluck().get(), 2);
});

test("unobserved, idle, failed and stale channels stay distinct", t => {
  const { db, put } = setup(t);
  put({ coverage: {channel_observations: [
    {channel:"Snell", ts:at, status:"available"}, {channel:"anyT", ts:at, status:"unavailable"},
    {channel:"D", ts:at, status:"inactive"}, {channel:"C", ts:"2026-04-14T19:00:00Z", status:"sampled"}
  ]}}, now);
  const rows = channelCoverage(db, {startUtc: previous, endUtc: now}, []);
  const state = id => rows.find(r => r.channel === "Channel " + id).status;
  assert.deepEqual(["Snell","anyT","D","C","B"].map(state), ["available","unavailable","inactive","stale","missing"]);
  assert.ok(rows.every(r => r.bytes === null && r.transportBytes === null));
});
