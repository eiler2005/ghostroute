import test from "node:test";
import assert from "node:assert/strict";
import { advanceDrop } from "../lib/release-quality/regression.mjs";
const MIN = 60000;
const DAY = 86400000;
const LEN = 45 * MIN;
const T = Date.UTC(2026, 0, 10, 12);
const w = (end, over = {}) => ({ start: end - LEN, end, eligible: true, domains: 80, applications: 80, udpShare: 30, infrastructureShare: 10, ...over });
const hist = (end, field, value, days = 7) => Array.from({ length: days }, (_, i) => w(end - (i + 1) * DAY, { [field]: value }));
function* seq(end, n, over) { for (let i = 0; i < n; i += 1) yield w(end + i * 45 * MIN, over); }
const shape = (r) => [r.state, r.severity, r.baseline, r.drop, r.shifted];

test("insufficient when under three prior days or the field has a zero denominator", () => {
  assert.deepEqual(shape(advanceDrop(undefined, w(T, { domains: 50 }), hist(T, "domains", 80, 2), "domains")), ["insufficient", null, null, null, false]);
  assert.deepEqual(shape(advanceDrop(undefined, w(T, { domains: null }), hist(T, "domains", 80), "domains")), ["insufficient", null, null, null, false]);
});

test("drop is provisional first and confirmed on the second nonoverlapping window only", () => {
  const h = [0, 45].flatMap(offset => hist(T + offset * MIN, "domains", 80));
  for (const [v, sev, drop] of [[65, "warning", 15], [55, "critical", 25]]) {
    const [a1, a2] = [...seq(T, 2, { domains: v })];
    const p = advanceDrop(undefined, a1, h, "domains");
    assert.deepEqual(shape(p), ["provisional", sev, 80, drop, false]);
    assert.deepEqual(shape(advanceDrop(p, a2, h, "domains")), ["confirmed", sev, 80, drop, false]);
  }
  const p2 = advanceDrop(undefined, w(T, { domains: 65 }), h, "domains");
  assert.deepEqual(shape(advanceDrop(p2, w(T + 5 * MIN, { domains: 65 }), h, "domains")), ["provisional", "warning", 80, 15, false]);
});

test("confirmed survives a gap and needs two nonoverlapping clean windows to recover", () => {
  const h = [0, 45, 90].flatMap(offset => hist(T + offset * MIN, "domains", 80));
  const [d1, d2] = [...seq(T, 2, { domains: 55 })];
  let r = advanceDrop(advanceDrop(undefined, d1, h, "domains"), d2, h, "domains");
  r = advanceDrop(r, w(d2.end + DAY, { eligible: false, domains: null }), h, "domains");
  assert.deepEqual([r.state, r.severity], ["confirmed", "critical"]);
  assert.deepEqual([r.direction, r.firstSeen, r.lastSeen], ["regression", d1.end, d2.end]);
  const [g1, g2] = [...seq(d2.end + 2 * DAY, 2, { domains: 78 })];
  r = advanceDrop(r, g1, h, "domains");
  assert.deepEqual([r.state, r.severity], ["recovering", "critical"]);
  const recovered = advanceDrop(r, g2, h, "domains");
  assert.deepEqual(shape(recovered), ["recovered", null, 80, 2, false]);
  assert.deepEqual([recovered.firstSeen, recovered.lastSeen], [d1.end, d2.end]);
});

test("collector changes block baselines and direction compares the metric with its own median", () => {
  const prior = hist(T, "domains", 80);
  const check = changes => advanceDrop(null, w(T, changes), prior, "domains").direction;
  assert.equal(check({ collector: "different" }), "unknown");
  assert.equal(check({ domains: 84 }), "improving");
  assert.equal(check({ domains: 80.5 }), "stable");
  assert.equal(check({ domains: 78 }), "declining");
});

test("day boundary matches the same clock time across midnight within fifteen minutes", () => {
  const midnight = Date.UTC(2026, 0, 10, 0, 5);
  const h = Array.from({ length: 5 }, (_, i) => w(midnight - (i + 1) * DAY - 10 * MIN)).concat(Array.from({ length: 5 }, (_, i) => w(midnight - (i + 1) * DAY + 6 * 3600000, { domains: 0 })));
  assert.deepEqual(shape(advanceDrop(undefined, w(midnight, { domains: 60 }), h, "domains")), ["provisional", "critical", 80, 20, false]);
});

test("future windows, duplicate days and ineligible entries cannot move the median baseline", () => {
  const h = hist(T, "domains", 80, 3).concat([w(T + DAY, { domains: 0 }), w(T - DAY + 12 * MIN, { domains: 0 }), w(T - DAY - 14 * MIN, { domains: 0, eligible: false })]);
  assert.deepEqual(shape(advanceDrop(undefined, w(T, { domains: 60 }), h, "domains")), ["provisional", "critical", 80, 20, false]);
  assert.deepEqual(shape(advanceDrop(undefined, w(T, { domains: 60 }), [70, 85, 90].map((v, i) => w(T - (i + 1) * DAY, { domains: v })), "domains")), ["provisional", "critical", 85, 25, false]);
});

test("domains and applications drop independently against their own baselines", () => {
  const h = hist(T, "domains", 80);
  const s = w(T, { domains: 80, applications: 55 });
  const r = advanceDrop(undefined, s, h, "domains");
  assert.deepEqual(shape(r), ["normal", null, 80, 0, false]);
  assert.equal(r.lastEnd, T);
  assert.deepEqual(shape(advanceDrop(undefined, s, h, "applications")), ["provisional", "critical", 80, 25, false]);
});

test("a udpShare shift of twenty points is flagged separately from the drop state", () => {
  const h = hist(T, "udpShare", 30);
  assert.deepEqual(shape(advanceDrop(undefined, w(T, { udpShare: 55 }), h, "domains")), ["normal", null, 80, 0, true]);
  assert.deepEqual(shape(advanceDrop(undefined, w(T, { udpShare: 49 }), h, "domains")), ["normal", null, 80, 0, false]);
});
