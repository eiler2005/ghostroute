import test from "node:test";
import assert from "node:assert/strict";
import { consoleGateReport } from "../scripts/lib/console-gate.mjs";

const ok = { id: "router", status: "OK" };
const missing = { status: "CRIT", id: "vps_edge_tcp443_listener", evidence: "ansible_or_vault=missing" };
const dns = { ...missing, id: "vps_edge_public_dns53_closed" };

test("control checks are unavailable in Console, original deployment decision stays strict", () => {
  const gate = { overall_status: "CRIT", checks: [...Array(40).fill(ok), missing, dns] };
  const display = consoleGateReport(gate);
  assert.equal(display.status, "N/A");
  assert.equal(display.checks.length, 10);
  assert.deepEqual(display.checks.slice(0, 2).map(row => row.status), ["N/A", "N/A"]);
  assert.equal(gate.overall_status, "CRIT");
  assert.equal(gate.checks[40].status, "CRIT");
});

test("do not hide real failures after the first ten rows, even next to missing checks", () => {
  for (const bad of [{ ...missing, evidence: "ansible=failed" }, { ...dns, evidence: "dns53=FAIL" },
    { ...missing, id: "vps_edge_other" }, { ...dns, evidence: "ansible_or_vault=missing dns53=FAIL" }]) {
    const view = consoleGateReport({ overall_status: "CRIT", checks: [...Array(40).fill(ok), missing, bad] });
    assert.equal(view.status, "CRIT");
    assert.equal(view.checks.length, 10);
    assert.equal(view.checks[0], bad);
  }
  assert.equal(consoleGateReport({ status: "CRIT", checks: [ok] }).status, "CRIT");
  assert.equal(consoleGateReport({ checks: [ok, missing, { ...ok, status: "WARN" }] }).status, "WARN");
  assert.equal(consoleGateReport({ overall_status: "OK", checks: [ok] }).status, "OK");
});
