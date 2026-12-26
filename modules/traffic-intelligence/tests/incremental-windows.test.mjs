import test from "node:test";
import assert from "node:assert/strict";
import { planBucketReplay } from "../lib/accounting/bucket-replay.mjs";
import { toMskKey } from "../lib/accounting/time/window.mjs";

const at = "2026-03-16T08:00:00.000Z";
const next = "2026-03-16T08:05:00.000Z";
const sample = { collected_at: at, destination_key: "a.invalid", client_key: "client",
  route: "Unknown", bytes: 42, unknown_bytes: 42, measurement_role: "volume" };
const plan = (facts, previous) => planBucketReplay(facts, previous);
const first = plan([sample]);
test("cached Moscow labels retain exact instants through midnight, offsets and clock transitions", () => {
  const times = [
    "2026-12-31T20:59:59.999Z", "2027-01-01T00:00:00+03:00",
    "2014-10-25T21:59:59.999Z", "2014-10-25T22:00:00Z",
  ];
  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  for (const time of [...times, ...times.toReversed()]) {
    const date = new Date(time);
    const expected = clock.format(date).replace(" ", "T");
    assert.equal(toMskKey(time), expected.slice(0, 10));
    assert.equal(toMskKey(date, "hour"), expected.slice(0, 13));
    assert.equal(toMskKey(date.getTime(), "5min"), expected.slice(0, 15) + (Number(expected.at(-1)) < 5 ? "0" : "5"));
  }
  for (let i = 0; i < 4100; i++) toMskKey(Date.parse(times[0]) + i);
  assert.equal(toMskKey(times[0]), "2026-12-31");
});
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
