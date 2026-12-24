import { test } from "node:test";
import assert from "node:assert/strict";
import { selectDnsAliasRows } from "../lib/accounting/device-attribution.mjs";

function record(id, profile, client = "source") {
  return { id, client, client_ip: "192.0.2.3", device_key: "shared",
    domain: "site" + id + ".example.invalid",
    evidence_json: JSON.stringify({ id: "event" + id, domain: "other.example.invalid", profile }) };
}

test("unrelated DNS queries do not trigger a device lookup per event", () => {
  function* many() {
    for (let i = 0; i < 10_000; ++i) yield record(i, "unrelated");
  }
  let resolutions = 0;
  const rows = selectDnsAliasRows(many(), new Set(["absent"]), 300, source => {
    resolutions++;
    assert.doesNotMatch(JSON.stringify(source), /event|example\.invalid/);
    return [source.raw.profile];
  }, () => assert.fail("unrelated rows must not be decorated"));
  assert.deepEqual(rows, []);
  assert.equal(resolutions, 1);
});

test("profile, observed address, device and label stay distinct even on a shared address", () => {
  const sources = [
    record(9, "first"), record(8, "second"), record(7, "first", "different"),
    { ...record(6, "first"), client_ip: "192.0.2.7" },
    { ...record(5, "first"), device_key: "other" },
    { ...record(4, "first"), evidence_json: '{"profile":"first","mac":"00:00:5e:00:53:01"}' },
    record(3, "first"), record(2, "first"), record(1, "first"),
  ];
  const aliases = row => [row.raw.profile === "first" && row.client === "source" &&
    row.device_key === "shared" && row.client_ip === "192.0.2.3" && !row.raw.mac ? "Client-A" : "Client-B"];
  const rows = selectDnsAliasRows(sources, new Set(["client-a"]), 2, aliases, r => r.id === 9 ? null : r);
  assert.deepEqual(rows, [sources[6], sources[7]]);
  assert.deepEqual(selectDnsAliasRows(sources, new Set(["client-b"]), 10, aliases, r => r), sources.slice(1,6));
});

test("a DNS event ID and a domain cannot identify the device", () => {
  const rows = [{ ...record(3, "other"), id: "picked", domain: "picked", evidence_json: '{"id":"picked"}' },
    { ...record(4, "other"), evidence_json: "not JSON" }];
  assert.deepEqual(selectDnsAliasRows(rows, new Set(["picked"]), 20,
    s => [s.id, s.raw.id, s.domain].filter(Boolean), r => r), []);
});
