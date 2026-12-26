import { test } from "node:test";
import assert from "node:assert/strict";
import { clientActivityByHour } from "../lib/accounting/client-activity.mjs";

const r = (t, total, vps, direct, route = "VPS") => ({
  collected_at: t, total_bytes: total, via_vps_bytes: vps, direct_bytes: direct,
  channel: "c", route, confidence: "high",
});

test("deduplication keeps the largest total per time, first on ties, before computing deltas", () => {
  const out = clientActivityByHour([
    r("2026-01-01T10:20:00Z", 30, 20, 10),
    r("2026-01-01T10:00:00Z", 10, 10, 0),
    r("2026-01-01T10:20:00Z", 25, 25, 0),
    r("2026-01-01T10:10:00Z", 10, 10, 0),
    r("2026-01-01T10:20:00Z", 30, 5, 25),
  ]);
  assert.deepEqual(out, [{
    hour_key: "2026-01-01T13:00:00+03:00", bytes: 30, via_vps_bytes: 20,
    direct_bytes: 10, samples: 2, mode: "delta", channel: "c", route: "Mixed",
    confidence: "high", latest_collected_at: "2026-01-01T10:20:00Z",
  }]);
});

test("single first sample keeps full snapshot", () => {
  const [h] = clientActivityByHour([r("2026-01-01T10:00:00Z", 7, 0, 7, "Direct")]);
  assert.deepEqual([h.bytes, h.mode, h.route, h.samples], [7, "snapshot", "Direct", 1]);
});

test("cross-hour and MSK midnight split", () => {
  const out = clientActivityByHour([
    r("2026-01-01T20:30:00Z", 100, 100, 0),
    r("2026-01-01T20:50:00Z", 150, 130, 20),
    r("2026-01-01T21:10:00Z", 200, 150, 50),
  ]);
  assert.deepEqual(out.map((h) => h.hour_key), ["2026-01-01T23:00:00+03:00", "2026-01-02T00:00:00+03:00"]);
  assert.deepEqual([out[0].bytes, out[0].mode, out[0].samples], [150, "delta", 2]);
  assert.deepEqual([out[1].bytes, out[1].via_vps_bytes, out[1].direct_bytes, out[1].mode], [50, 20, 30, "delta"]);
});

test("reset clamps deltas independently, then resumes", () => {
  const out = clientActivityByHour([
    r("2026-01-01T10:00:00Z", 100, 80, 20),
    r("2026-01-01T10:10:00Z", 5, 5, 30),
    r("2026-01-01T10:20:00Z", 15, 8, 40),
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].bytes, out[0].via_vps_bytes, out[0].direct_bytes, out[0].samples], [110, 83, 40, 3]);
});

test("empty, zero and unclassified counter readings preserve the available evidence", () => {
  assert.deepEqual(clientActivityByHour([]), []);
  assert.deepEqual(clientActivityByHour([r("2026-01-01T10:00:00Z", 0, 0, 0)]), []);
  const [unclassified] = clientActivityByHour([r("invalid", 5, 0, 0, "Unknown")]);
  assert.equal(unclassified.hour_key, "invalid");
  assert.equal(unclassified.route, "Unknown");
  const [via] = clientActivityByHour([r("2026-01-01T10:00:00Z", 7, 7, 0, "Unknown")]);
  assert.equal(via.route, "VPS");
});

test("a zero baseline is retained across duplicate readings and complete resets", () => {
  const zero = r("2026-01-01T10:00:00Z", 0, 0, 0);
  const hours = clientActivityByHour([
    zero, { ...zero }, r("2026-01-01T10:15:00Z", 15, 5, 10),
    r("2026-01-01T10:20:00Z", 0, 0, 0),
    r("2026-01-01T11:00:00Z", 8, 0, 0, ""),
  ]);
  assert.deepEqual(hours.map(h => [h.bytes, h.route, h.mode, h.samples]), [
    [15, "Mixed", "delta", 1], [8, "Unknown", "delta", 1],
  ]);
});
