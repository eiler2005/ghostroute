import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatTrafficTypeSummary } from "../modules/traffic-intelligence/lib/traffic-type-summary.mjs";

const cli = fileURLToPath(new URL("../modules/traffic-intelligence/bin/traffic-coverage.mjs", import.meta.url));
const runner = fileURLToPath(new URL("run-traffic.sh", import.meta.url));
const iso = time => new Date(time).toISOString();
const now = Math.floor(Date.now() / 1000) * 1000;
const start = now - 60_000 - 12 * 300_000;
const marker = "private-fixture-marker";

function fixture({ named = 4_500_000, firstSlot = 0 } = {}) {
  const traffic_facts = [], flow_samples = [], dns_queries = [], dns_links = [];
  const source = "conntrack_connection_delta", client_ip = "192.0.2.7";
  for (let slot = firstSlot; slot <= 12; slot++) {
    const ts = iso(start + slot * 300_000);
    for (const [peer, bytes] of [named, 10_000_000 - named].entries()) {
      const sample_id = `${marker}-sample-${slot}-${peer}`;
      const fact_id = `${marker}-fact-${slot}-${peer}`;
      const ip = `203.0.113.${slot * 2 + peer + 1}`;
      const sample = { sample_id, ts, client_ip, remote_ip: ip, remote_port: "443", proto: "tcp",
        source, allocation_basis: "observed_delta", status: "ok", connections: 1,
        out_bytes: 10, in_bytes: bytes - 10, total_bytes: bytes };
      const fact = { fact_id, sample_id, event_ts_utc: ts, evidence_level: "flow_sample",
        client_ip, client_key: client_ip, protocol: "tcp", destination: ip, destination_ip: ip, destination_port: "443",
        destination_kind: "ip", dns_status: "no_match", route: "Unknown", bytes, bytes_up: 10,
        bytes_down: bytes - 10, via_vps_bytes: 0, direct_bytes: 0, unknown_bytes: bytes, connections: 1,
        sources: ["traffic-evidence", source], accounting_status: "ok", allocation_basis: "observed_delta",
        byte_confidence: "observed" };
      if (peer === 0) {
        const host = `${marker}.googlevideo.com`;
        Object.assign(sample, { name_source: "flow_host", connection_name: host, stream_key: "cafe7a66eafb093d",
          connection_start_utc: ts, name_observed_utc: ts });
        Object.assign(fact, { connection_host: host, destination: host, destination_kind: "domain",
          destination_confidence: "connection_host" });
      }
      flow_samples.push(sample);
      traffic_facts.push(fact);
    }
  }
  return { schema_version: 3, generated_at: iso(now), source: { source_report: "traffic-evidence" },
    traffic_facts, dns_links, traffic_evidence: { schema_version: 1, flow_samples, dns_queries, collector_metrics: { revision: "c011ec7" },
      flow_poll_counts: flow_samples.filter((_, n) => n % 2 === 0).slice(-9).map(({ ts }) => ({ ts, facts: 2 })) },
    collector_metrics: { source_row_counts: { traffic_facts: traffic_facts.length,
      flow_samples: flow_samples.length, dns_queries: 0, dns_links: 0 } } };
}

const run = (input, ...args) => spawnSync(process.execPath, [cli, ...args], {
  input: JSON.stringify(input), encoding: "utf8", timeout: 5000,
});

test("summary labels type and confidence in both languages and keeps unknown keys private", () => {
  const result = { flowBytes: 100, destinations: { identifiedBytes: 74 },
    applications: { identifiedCatalogBytes: 60 },
    trafficTypes: { typedBytes: 74, tentativeBytes: 5, unknownBytes: 21,
      byConfidence: { high: 60, medium: 14, low: 5, unknown: 21 },
      byType: { video_streaming: { high: 60 }, [marker]: { medium: 4 }, p2p_transfer: { medium: 10 },
        possible_p2p_video: { low: 5 }, unknown: { unknown: 21 } } } };
  const en = formatTrafficTypeSummary(result, "en");
  assert.match(en, /Video streaming — 60 bytes \(60%\) · high/);
  assert.match(en, /Catalog applications across all flows \(A\/F\) — 60%/);
  assert.match(en, /P2P \/ Torrents — 10 bytes \(10%\) · medium/);
  assert.match(en, /Possible P2P video — 5 bytes \(5%\) · low/);
  assert.match(en, /Catalog applications among verified names \(A\/H\) — 81\.08%/);
  assert.ok(en.indexOf("Video streaming") < en.indexOf("Unknown type"));
  const ru = formatTrafficTypeSummary(result, "ru");
  assert.match(ru, /Потоковое видео — 60 байт \(60\s%\) · высокая/);
  assert.match(ru, /Возможное P2P-видео/);
  assert.match(ru, /P2P \/ Торренты — 10 байт \(10\s%\) · средняя/);
  assert.equal((en + ru).includes(marker), false);
});

test("release JSON and text use the same fail-closed verdict at a rounding boundary", () => {
  for (const [named, status, code] of [[4_500_000, "pass", 0], [4_499_999, "below_minimum", 1]]) {
    const input = fixture({ named });
    const json = run(input, "--check");
    const result = JSON.parse(json.stdout);
    assert.equal(result.status, status);
    assert.equal(json.status, code);
    const text = run(input, "--check", "--summary", "en");
    assert.equal(text.status, code);
    assert.match(text.stdout, new RegExp(`45% .*minimum 45% — ${code ? "not met" : "met"}`));
    assert.match(formatTrafficTypeSummary(result, "ru", { check: true }), /минимум 45\s%/);
    assert.match(text.stdout, /Polls — 9 \/ 9/);
    assert.match(text.stdout, /Sample window \(UTC\) — \d{4}-\d{2}-\d{2}T/);
    assert.match(text.stdout, /Measured flow volume \(F\) — 85\.83 MiB/);
    assert.equal(text.stdout.includes(marker), false);
  }
  const invalid = run({ [marker]: true }, "--check", "--summary", "ru");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stdout, /некорректные данные/);
  assert.match(invalid.stdout, /Измерения покрытия недоступны/);
  assert.equal(invalid.stdout.includes(marker), false);
  const short = run(fixture({ firstSlot: 11 }), "--check", "--summary", "en");
  assert.equal(short.status, 1);
  assert.match(short.stdout, /Polls — 2 \/ 9/);
  assert.match(short.stdout, /Reasons — missing polls or irregular spacing/);
});

test("the release command needs nine real receipts even with passing coverage", () => {
  const data = fixture();
  data.traffic_evidence.flow_poll_counts[0].facts++;
  const invalid = run(data, "--check");
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).quality.integrity, "invalid");
  delete data.traffic_evidence.flow_poll_counts;
  const legacy = run(data, "--check", "--summary", "ru");
  assert.equal(legacy.status, 1);
  assert.match(legacy.stdout, /нет подтверждений опросов/);
  const old = fixture();
  delete old.traffic_evidence.collector_metrics;
  assert.equal(JSON.parse(run(old, "--check").stdout).quality.overall, "unavailable");
});

test("summary works in simple, one-hour and cold-start modes", () => {
  const empty = { schema_version: 3, traffic_facts: [] };
  const simple = run(empty, "--summary", "en");
  assert.equal(simple.status, 0);
  assert.match(simple.stdout, /diagnostic only/);
  assert.match(simple.stdout, /H\/F\) — unavailable/);
  assert.equal(JSON.parse(run(empty).stdout).flowBytes, 0);
  const hour = run(fixture(), "--hour", iso(start), "--summary", "ru");
  assert.equal(hour.status, 0, hour.stderr);
  assert.match(hour.stdout, /только диагностика/);

  const dir = mkdtempSync(join(tmpdir(), "traffic-summary-"));
  try {
    const path = join(dir, marker);
    const journal = [{ kind: "ready", slots: 13, interval: 300, first: start / 1000 }];
    for (let slot = 0; slot <= 12; slot++) {
      journal.push({ kind: "slot", slot, boundary: start / 1000 + slot * 300, seconds: 275,
        snapshot: { time: start + slot * 300_000,
        facts: slot ? 2 : 0, reason: slot ? "sampled" : "baseline_initialized" } });
    }
    journal.push({ kind: "end", status: "complete", reason: "complete" });
    writeFileSync(path, journal.map(row => JSON.stringify(row)).join("\n") + "\n");
    const lab = run(fixture({ firstSlot: 1 }), "--summary", "en", "--lab-hour", path);
    assert.equal(lab.status, 0, lab.stderr);
    assert.match(lab.stdout, /diagnostic only/);
    assert.equal((lab.stdout + lab.stderr).includes(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const args of [["--summary", marker], ["--summary", "en", "--summary", "ru"],
    ["--check", "--summary", "en", "--since", iso(start)]]) {
    const result = run(fixture(), ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(marker), false);
  }
});

test("quality runner forwards only the presentation option and preserves the gate status", () => {
  const dir = mkdtempSync(join(tmpdir(), "traffic-summary-runner-"));
  const path = join(dir, "tests", "run-traffic.sh");
  const put = (relative, text) => {
    const file = join(dir, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { mode: 0o700 });
  };
  try {
    put("tests/run-traffic.sh", readFileSync(runner));
    put("modules/traffic-observatory/bin/traffic-facts", "#!/bin/sh\nprintf 'fixture\\n'\n");
    put("bin/node", "#!/bin/sh\nshift\ncat >/dev/null\nprintf '%s\\n' \"$@\"\nexit 1\n");
    const quality = (...args) => spawnSync("bash", [path, "--quality", ...args],
      { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` }, timeout: 5000 });
    for (const tail of [[], ["--summary", "en"], ["--summary", "ru"]]) {
      const result = quality(...tail);
      assert.equal(result.status, 1);
      assert.deepEqual(result.stdout.trim().split("\n"), ["--check", ...tail]);
    }
    for (const tail of [["--summary en"], ["--summary", marker], ["--summary", "en", "--since", marker],
      ["--since", marker], ["--summary"]]) {
      const result = quality(...tail);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.includes(marker), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
