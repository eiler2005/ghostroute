import test from "node:test";
import assert from "node:assert/strict";
import { planBucketReplay } from "../lib/accounting/bucket-replay.mjs";

const at = "2026-03-16T08:00:00.000Z";
const next = "2026-03-16T08:05:00.000Z";
const sample = { collected_at: at, destination_key: "a.invalid", client_key: "client",
  route: "Unknown", bytes: 42, unknown_bytes: 42, measurement_role: "volume" };
const plan = (facts, previous) => planBucketReplay(facts, previous);
const first = plan([sample]);
test("replay only ignores publication metadata and already projected raw input", () => {
  const fact = { ...sample, rowid: 77, snapshot_id: 12, raw: { raw_refs: [{ line: 42 }] } };
  assert.deepEqual([...plan([fact], first.inputs).reused], [at]);
  assert.equal(first.reused.size, 0);
});
for (const [field, value] of Object.entries({
  bytes: 41, client_key: "user", client_label: "Fixture", channel: "Example", measurement_role: "detail",
  destination_key: "b.invalid", route: "Direct", route_status: "verified", confidence: "exact",
  traffic_class: "personal_cloud", connections: 3, app_parts: { part: { bytes: 42 } },
})) {
  test(`recheck interval when ${field} changes`, () => {
    assert.equal(plan([{ ...sample, [field]: value }], first.inputs).reused.size, 0);
  });
}
test("a late arrival invalidates only its five-minute interval", () => {
  const second = { ...sample, collected_at: next };
  const last = plan([sample, second]);
  assert.deepEqual([...plan([sample, second, sample], last.inputs).reused], [next]);
  assert.equal(plan([second], last.inputs).inputs[at], undefined);
});
test("preserve input order within a bucket and ignore interleaving across buckets", () => {
  const more = { ...sample, bytes: 1 };
  const second = { ...sample, collected_at: next };
  const last = plan([sample, more, second]);
  assert.deepEqual([...plan([more, sample, second], last.inputs).reused], [next]);
  assert.equal(plan([sample, second, more], last.inputs).reused.size, 2);
});
