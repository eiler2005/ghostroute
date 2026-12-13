import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { trafficCoverage } from "../modules/traffic-intelligence/lib/traffic-coverage.mjs";
import { classifyAppFamily, isClientFacingAppFamily } from "../modules/traffic-intelligence/lib/app-family.mjs";

const cli = fileURLToPath(new URL("../modules/traffic-intelligence/bin/client-day.mjs", import.meta.url));

function run(report) {
  return spawnSync(process.execPath, [cli], {input: JSON.stringify(report), encoding: "utf8"});
}

function read(report) {
  const result = run(report);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const client = { ip: "192.0.2.10", current: true, up: 20, down: 80, total: 100 };
const report = { source: "conntrack", measured_bytes: 100, clients: [client], intervals: 1 };

test("reviewed media and messenger names stay within their DNS suffixes", () => {
  for (const [family, suffixes] of [
    ["VK / Mail.ru", ["vkuser.net", "vkusercdn.ru", "vkuserlive.com", "userapi.ru", "cdn-vk.net",
      "cdn-vk.ru", "vk-cdn.me", "vk.me", "vkmessenger.app", "vkmessenger.com", "vkclips.app", "vklive.app"]],
    ["Reddit", ["reddit.com", "redd.it", "redditmedia.com", "redditstatic.com"]],
    ["Signal", ["chat.signal.org", "storage.signal.org", "cdn.signal.org", "cdn2.signal.org",
      "cdn3.signal.org", "voip.signal.org", "signal.art", "signal.group", "signal.me", "signal.link", "signal.tube"]],
  ]) {
    for (const suffix of suffixes) {
      assert.equal(classifyAppFamily("edge." + suffix).app_family, family, suffix);
      assert.equal(isClientFacingAppFamily("not" + suffix), false, suffix);
      assert.equal(isClientFacingAppFamily(suffix + ".example.invalid"), false, suffix);
    }
  }
  for (const name of ["vkcloud-static.ru", "vktech-static.ru", "vkpay.ru", "stats.vk-portal.net",
    "reddit.map.fastly.net", "redditinc.com", "signalusers.org", "updates.signal.org", "uptime.signal.org"]) {
    assert.equal(isClientFacingAppFamily(name), false, name);
  }
});

test("ads and telemetry retain named bytes without direct or shared app credit", () => {
  const names = [["flow_host", "cdn2.signal.org", 20], ["dns_answer", "v.redd.it", 15],
    ["flow_host", "media.vkusercdn.ru", 10]];
  for (const host of ["analytics.vk.ru", "x.ms.vk.com", "advk.vk.ru", "target.vk.com", "adv.vk.com",
    "ads.vk.ru", "adblogger.vk.ru", "r0.mradx.net", "top-fwz1.mail.ru", "events.redditmedia.com",
    "pixel-config.reddit.com", "alb.reddit.com", "w3-reporting.reddit.com", "pi.reddit.com",
    "telemetry.vkmessenger.app", "ads.cdn2.signal.org"]) {
    names.push([names.length % 2 ? "dns_answer" : "flow_host", host, 1]);
    assert.equal(isClientFacingAppFamily(host), false, host);
  }
  const day = read({ ...report, clients: [{ ...client, names }] });
  assert.deepEqual(day.apps, { Signal: 20, Reddit: 15, "VK / Mail.ru": 10 });
  const traffic_facts = names.map(([source, name, bytes], index) => ({ fact_id: String(index),
    evidence_level: "flow_sample", event_ts_utc: "2026-03-16T08:00:00Z", bytes, traffic_class: "client",
    destination_kind: "domain", destination: name, ...(source === "dns_answer"
      ? { dns_status: "exact", dns_qname: name }
      : { dns_status: "no_match", connection_host: name, destination_confidence: "connection_host" }) }));
  const v3 = trafficCoverage({ schema_version: 3, traffic_facts });
  assert.equal(v3.destinations.identifiedBytes, day.coverage.domain_bytes);
  assert.equal(v3.applications.attributedBytes, 45);
  const shared = { dns_status: "shared", client_ip: "192.0.2.1", destination_kind: "ip",
    destination_ip: "198.51.100.10", dns_candidate_domains: ["i.redd.it", "v.redd.it"] };
  assert.equal(classifyAppFamily(shared).app_source, "dns_consensus");
  for (const other of ["events.redditmedia.com", "cdn2.signal.org", "reddit.map.fastly.net"]) {
    assert.equal(isClientFacingAppFamily(classifyAppFamily({ ...shared, dns_candidate_domains:
      ["i.redd.it", other] })), false, other);
  }
});

test("shared app evidence stays separate from DNS, domains and single-name apps", () => {
  const shared = [
    [["i.redd.it", "v.redd.it"], 35],
    [["cdn2.signal.org", "i.redd.it"], 15],
    [["events.redditmedia.com", "i.redd.it"], 10],
    [["i.redd.it", "unknown.invalid"], 5],
  ];
  const row = { ...client, names: [["flow_host", "youtu.be", 20]], shared };
  const day = read({ ...report, clients: [row, { ...client, current: false }],
    measured_bytes: 200, unnamed_bytes: { shared: 65, tcp: 115 } });
  assert.deepEqual(day.apps, { YouTube: 20 });
  assert.deepEqual(day.consensus_apps, { Reddit: 35 });
  assert.equal(day.coverage.domain_bytes, 20);
  assert.equal(day.coverage.dns_bytes, 0);
  assert.equal(day.coverage.app_bytes, 20);
  assert.equal(day.coverage.shared_candidate_bytes, 65);
  assert.equal(day.coverage.consensus_bytes, 35);
  assert.equal(day.coverage.app_with_consensus_bytes, 55);
  assert.equal(day.coverage.app_with_consensus_pct, 27.5);
  assert.equal(day.clients[0].coverage.app_with_consensus_pct, 55);
  assert.equal(day.clients[1].coverage.consensus_bytes, undefined);
});

test("shared sets must be canonical, disjoint from names and bounded by shared bytes", () => {
  const valid = [["i.redd.it", "v.redd.it"], 15];
  for (const shared of [null, [valid, valid], [valid[0]], [[valid[0], -2]], [[valid[0], 16]],
      [["bad", 10]], [[["i.redd.it"], 1]], [[["i.redd.it", "i.redd.it"], 1]],
      [[["i.redd.it", "v.redd.it."], 1]], [[["v.redd.it", "i.redd.it"], 1]],
      [[["I.redd.it", "v.redd.it"], 1]], [[["i.redd.it", "v.redd.x"], 1]],
      [[Array.from({ length: 32 }, (_, i) => String(i).padStart(2, "0") + ".long.invalid"), 1]]]) {
    assert.equal(run({ ...report, clients: [{ ...client, shared }], unnamed_bytes: { shared: 15 } }).status, 1);
  }
  assert.equal(run({ ...report, clients: [{ ...client, shared: [valid] }] }).status, 1);
  assert.equal(run({ ...report, clients: [{ ...client, names: [["flow_host", "youtu.be", 90]],
    shared: [valid] }], unnamed_bytes: { shared: 15 } }).status, 1);
});

test("catalog evidence is byte weighted across all owners, including unnamed traffic", () => {
  const names = [["dns_answer", "youtu.be", 10], ["flow_host", "rr.example.googlevideo.com", 45],
    ["dns_answer", "unknown.invalid", 5], ["flow_host", "instagram.com", 20]];
  const input = { ...report, measured_bytes: 1000, clients: [
    { ...client, names }, { ...client, current: false, down: 780, total: 800 },
    { ...client, ip: "192.0.2.11", names: [["flow_host", "youtube.com", 25]] },
  ] };
  const data = read(input);
  assert.equal(data.diagnostic_only, true);
  assert.equal(data.intervals, 1);
  assert.deepEqual(data.clients[0].names, names);
  assert.deepEqual(data.clients[0].coverage, { bytes: 100, dns_bytes: 15, host_bytes: 65,
    domain_bytes: 80, app_bytes: 75, dns_pct: 15, domain_pct: 80, app_pct: 75 });
  assert.deepEqual(data.clients[0].apps, { YouTube: 55, "Instagram / Meta": 20 });
  assert.deepEqual(data.clients[1].apps, {});
  assert.equal(data.clients[1].coverage.app_pct, 0);
  assert.deepEqual(data.apps, { YouTube: 80, "Instagram / Meta": 20 });
  assert.deepEqual(data.coverage, { bytes: 1000, dns_bytes: 15, host_bytes: 90,
    domain_bytes: 105, app_bytes: 100, dns_pct: 1.5, domain_pct: 10.5, app_pct: 10 });
});

test("background, provider and substring hints do not become app bytes", () => {
  const names = [["flow_host", "clients3.google.com", 20], ["dns_answer", "youtube.com.example.invalid", 30],
    ["dns_answer", "push.apple.com", 10], ["dns_answer", "example.cloudfront.net", 20],
    ["flow_host", "ads.youtube.com", 20]];
  const data = read({ ...report, clients: [{ ...client, names }] });
  assert.equal(data.coverage.domain_pct, 100);
  assert.equal(data.coverage.app_bytes, 0);
  assert.deepEqual(data.apps, {});
});

test("v3 and client-day agree on background names even when the row lacks a service flag", () => {
  const names = [["dns_answer", "ads.youtube.com", 35], ["flow_host", "push.apple.com", 45],
    ["flow_host", "video.googlevideo.com", 20]];
  const day = read({ ...report, clients: [{ ...client, names }] });
  const rows = names.map(([source, name, bytes], index) => ({
    fact_id: String(index), evidence_level: "flow_sample", event_ts_utc: "2026-03-16T08:00:00Z",
    bytes, destination_kind: "domain", destination: name, traffic_class: "client",
    ...(source === "dns_answer" ? { dns_status: "exact", dns_qname: name }
      : { dns_status: "no_match", connection_host: name, destination_confidence: "connection_host" }),
  }));
  const v3 = trafficCoverage({ schema_version: 3, traffic_facts: rows });
  assert.equal(day.coverage.app_bytes, 20);
  assert.equal(v3.flowBytes, day.measured_bytes);
  assert.equal(v3.destinations.identifiedBytes, day.coverage.domain_bytes);
  assert.equal(v3.applications.attributedBytes, day.coverage.app_bytes);
});

test("accept the same short and alphanumeric labels as the router", () => {
  const names = [["flow_host", "lab.x", 10], ["dns_answer", "example.3com", 10]];
  const data = read({ ...report, clients: [{ ...client, names }] });
  assert.equal(data.coverage.domain_bytes, 20);
  assert.equal(data.coverage.app_bytes, 0);
});

test("distinguish no intervals, zero bytes and positive bytes without names", () => {
  for (const measured_bytes of [null, 0]) {
    const data = read({ ...report, measured_bytes, clients: [] });
    assert.equal(data.coverage.bytes, measured_bytes);
    for (const key of ["dns_pct", "domain_pct", "app_pct"]) assert.equal(data.coverage[key], null);
  }
  const data = read(report);
  assert.equal(data.coverage.bytes, 100);
  assert.equal(data.coverage.domain_pct, 0);
  assert.equal(data.coverage.app_pct, 0);
});

test("reject inconsistent counters, unsafe evidence and duplicate buckets without printing inputs", () => {
  const bucket = ["dns_answer", "private.invalid", 15];
  for (const bad of [{ ...report, measured_bytes: null }, { ...report, measured_bytes: 99 },
    { ...report, source: "estimate" }, ...[
      { up: 0 }, { up: -1, down: 101 }, { down: Number.MAX_SAFE_INTEGER },
      { names: [bucket, bucket] }, { names: [["flow_host", "private.invalid", 101]] },
      { names: [["dns_answer", "private.invalid", -1]] }, { names: [["shared", "private.invalid", 5]] },
      { names: [["flow_host", "https://private.invalid/", 10]] }, { names: [["dns_answer", "192.0.2.1", 1]] },
    ].map(fields => ({ ...report, clients: [{ ...client, ...fields }] }))]) {
    const result = run(bad);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private\.invalid|192\.0\.2/);
  }
});
