import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { catalogGaps } from "../bin/catalog-gaps.mjs";
import { classifyAppFamily, isClientAppMatch, unmatchedCatalogBucket } from "../lib/app-family.mjs";
import { trafficDetails } from "../lib/traffic-details.mjs";
import { formatTrafficTypeSummary } from "../lib/traffic-type-summary.mjs";
import { emptyBytes } from "../lib/release-quality/criteria.mjs";
import { comparePublication } from "../lib/release-quality/comparison.mjs";

const end = 1800000000;
const iso = sec => new Date(sec * 1000).toISOString();

function fixture(t, path = ":memory:") {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`create table traffic_facts(fact_id primary key,event_ts_utc,bytes,evidence_json,collected_at,evidence_level);
    create table traffic_dns_links(id,client_ip,destination_ip,evidence_json)`);
  const insert = db.prepare("insert into traffic_facts values(?,?,?,?,?,?)");
  function put(id, name, bytes, changes = {}, time = end - 30, stream = {}) {
    const ts = iso(time);
    const client = "192.0.2.10", ip = "198.51.100.10";
    const sample = { sample_id: id, ts, total_bytes: bytes, out_bytes: 0, in_bytes: bytes,
      status: "ok", source: "conntrack_event_delta", allocation_basis: "observed_delta",
      client_ip: client, remote_ip: ip, proto: "tcp", remote_port: 443, connections: 1,
      connection_start_utc: iso(time - 10), stream_key: "cafe7a66eafb093d",
      name_source: "flow_host", connection_name: name, name_observed_utc: iso(time - 9), ...stream };
    const fact = { fact_id: id, sample_id: id, traffic_class: "client", event_ts_utc: ts,
      evidence_level: "flow_sample", accounting_status: "ok", sources: ["traffic-evidence", sample.source],
      allocation_basis: sample.allocation_basis, byte_confidence: "observed", client_key: client, client_ip: client,
      destination_ip: ip, destination_port: 443, protocol: sample.proto, connections: 1,
      bytes, bytes_up: 0, bytes_down: bytes, via_vps_bytes: 0, direct_bytes: bytes, unknown_bytes: 0,
      route: "Direct", evidence_json: JSON.stringify({ sample }), dns_status: "no_match",
      destination_kind: "domain", destination: name, connection_host: name,
      destination_confidence: "connection_host", ...changes };
    insert.run(id, ts, bytes, JSON.stringify(fact), ts, fact.evidence_level);
  }
  return { db, put };
}

test("catalog CLI reads private snapshots and emits no partial rankings on invalid arguments", t => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-audit-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, "snapshot.db"), history = join(dir, "history.json");
  const { put } = fixture(t, path);
  put("sample", "private.invalid", 100, {}, end - 4 * 86400);
  writeFileSync(history, JSON.stringify({qualitySchemaVersion:1, recent:[]}));
  const cli = fileURLToPath(new URL("../bin/catalog-gaps.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, path, ...args], {encoding:"utf8"});
  const args = ["--private", String(end), "--days", "7", "--history", history];
  const accepted = run(...args);
  assert.equal(accepted.status, 0, accepted.stderr);
  const report = JSON.parse(accepted.stdout);
  assert.equal(report.publication.detailOnly, 1);
  assert.equal(report.top[0].name, "private.invalid");
  assert.equal(JSON.parse(run("--private", String(end)).stdout).allBytes, 0);
  writeFileSync(history, "{");
  for (const invalid of [args, [String(end)], ["--private", "--days", "8"], ["--private", "--days", "1.5"]]) {
    const denied = run(...invalid);
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, "");
    assert.ok(!denied.stderr.includes("private.invalid") && !denied.stderr.includes(dir));
  }
});

test("a single unordered five-minute batch counts each Moscow date once", t => {
  const { db, put } = fixture(t);
  const midnight = Date.parse("2026-03-16T21:00:00Z") / 1000;
  for (const offset of [-3, 5, -2, 2]) put(String(offset), "repeat.invalid", 10, {}, midnight + offset);
  const report = catalogGaps(db, midnight + 60, { days:1 });
  assert.equal(report.top[0].observedSlots, 1);
  assert.equal(report.top[0].observedDays, 2);
});

test("only verified single names qualify and duplicate samples contribute zero", t => {
  const { db, put } = fixture(t);
  put("a", "example.invalid", 10, {}, end - 259200);
  put("b", "example.invalid", 20);
  put("c", "example.invalid", 100, {}, end);
  put("d", "example.invalid", 100, {}, end - 259201);
  put("e", "youtube.com", 30);
  put("f", "example.invalid", 10, { traffic_class: "service_system" });
  put("g", "cdn.cloudfront.net", 10);
  put("h", "fake.invalid", 20, { dns_status: "shared" });
  put("i", "fake.invalid", 100, { bytes_up: 1 });
  put("j", "fake.invalid", 100, {}, end - 600);
  put("k", "fake.invalid", 100, {}, end - 600);
  const duplicate = db.prepare("select evidence_json from traffic_facts where fact_id='j'").get();
  const fact = JSON.parse(duplicate.evidence_json);
  fact.fact_id = "k";
  db.prepare("update traffic_facts set evidence_json=? where fact_id='k'").run(JSON.stringify(fact));
  const result = catalogGaps(db, end);
  assert.equal(result.excludedRows, 3);
  assert.equal(result.slotCoverage.observedSlots, 2);
  assert.equal(result.allBytes, 100);
  assert.equal(result.identifiedBytes, 80);
  assert.equal(result.matchedBytes, 30);
  assert.equal(result.backgroundBytes, 10);
  assert.equal(result.providerBytes, 10);
  assert.equal(result.ambiguousBytes, 20);
  assert.deepEqual(result.top, [{ name: "example.invalid", bytes: 30, tcpBytes: 30, udpBytes: 0,
    observedSlots: 2, observedDays: 2, identifiedPct: 37.5, allPct: 30 }]);
});

test("private gap sensitivity removes a whole stream and counts occupied slots once", t => {
  const { db, put } = fixture(t);
  const stream = { proto: "udp", connection_start_utc: iso(end - 405), name_observed_utc: iso(end - 404) };
  put("a", "sample.invalid", 40, {}, end - 390, stream);
  put("b", "sample.invalid", 40, {}, end - 90, stream);
  put("c", "sample.invalid", 60, {}, end - 30);
  const result = catalogGaps(db, end);
  assert.deepEqual(result.top, [{ name: "sample.invalid", bytes: 140, observedSlots: 2, tcpBytes: 60,
    udpBytes: 80, observedDays: 1, allPct: 100, identifiedPct: 100 }]);
  assert.deepEqual(result.transport.udp, { bytes: 80, named: 80, apps: 0 });
  assert.equal(result.impact.observed.all, 140);
  assert.equal(result.impact.withoutLargestIdentifiable.all, 60);
  assert.equal(result.impact.withoutLargestIdentifiable.gap, 60);
  assert.equal(result.impact.withoutLargestIdentifiable.maxGainPoints, 100);
  assert.doesNotMatch(JSON.stringify(result), /cafe7a66eafb093d|192\.0\.2/);
});

test("missing stream identity and empty denominators cannot create estimated gains", t => {
  const { db, put } = fixture(t);
  assert.equal(catalogGaps(db, end).impact.observed.appPct, null);
  put("none", "sample.invalid", 15, {}, end - 10, { stream_key: null });
  const result = catalogGaps(db, end);
  assert.equal(result.withoutStreamIdentityBytes, 15);
  assert.equal(result.impact.withoutLargestIdentifiable, null);
  assert.equal(result.impact.observed.maxGainPoints, null);
});

test("the 72-hour request distinguishes retained slots from missing or excluded evidence", t => {
  const { db, put } = fixture(t);
  const cutoff = end - 48 * 3600;
  const empty = { status: "partial", slotSeconds: 300, expectedSlots: 864, observedSlots: 0,
    missingSlots: 864, firstSampleAt: null, lastSampleAt: null };
  assert.deepEqual(catalogGaps(db, end).slotCoverage, empty);
  put("bad", "example.invalid", 10, { bytes_up: 1 }, cutoff - 1);
  for (let time = cutoff; time < end; time += 300) put(String(time), "example.invalid", 10, {}, time);
  put("last", "example.invalid", 5, {}, end - 0.5);
  put("outside", "example.invalid", 10, {}, end);
  const result = catalogGaps(db, end);
  assert.equal(result.excludedRows, 1);
  assert.deepEqual(result.slotCoverage, { ...empty, observedSlots: 576, missingSlots: 288,
    firstSampleAt: iso(cutoff), lastSampleAt: iso(end - 0.5) });
  for (let time = end - 259200; time < cutoff; time += 300) put(String(time), "example.invalid", 10, {}, time);
  assert.equal(catalogGaps(db, end).slotCoverage.status, "partial");
  db.exec("delete from traffic_facts where fact_id='bad'");
  assert.deepEqual(catalogGaps(db, end).slotCoverage, { ...empty, status: "all_slots_observed",
    observedSlots: 864, missingSlots: 0, firstSampleAt: iso(end - 259200), lastSampleAt: iso(end - 0.5) });
  db.prepare("delete from traffic_facts where fact_id=?").run(String(cutoff));
  assert.deepEqual(catalogGaps(db, end).slotCoverage, { ...empty, observedSlots: 863, missingSlots: 1,
    firstSampleAt: iso(end - 259200), lastSampleAt: iso(end - 0.5) });
});

test("a seven day review reports the retained subset and ranks recurring names by bytes", t => {
  const { db, put } = fixture(t);
  put("old", "old.invalid", 99, {}, end - 7 * 86400 - 1);
  put("first", "repeat.invalid", 20, {}, end - 7 * 86400);
  put("second", "repeat.invalid", 11, {}, end - 60);
  put("single", "large.invalid", 30, {}, end - 60);
  assert.equal(catalogGaps(db, end).allBytes, 41);
  const report = catalogGaps(db, end, { days: 7 });
  assert.equal(report.slotCoverage.expectedSlots, 2016);
  assert.equal(report.slotCoverage.observedSlots, 2);
  assert.equal(report.slotCoverage.status, "partial");
  assert.deepEqual(report.top.map(g => [g.name, g.bytes, g.observedDays]),
    [["repeat.invalid", 31, 2], ["large.invalid", 30, 1]]);
  for (const days of [0, -1, 1.5, 8, NaN]) assert.throws(() => catalogGaps(db, end, { days }));
});

test("publication audit separates measurement changes, name revisions and application changes", t => {
  const { db, put } = fixture(t);
  const time = i => end - 240 - i * 300;
  const poll = i => ({ time: time(i) * 1000, verified: true, facts: 1, ...emptyBytes(),
    flowBytes: 40, tcpBytes: 40, downloadBytes: 40, namedBytes: 40, appBytes: 40 });
  for (let i = 0; i < 6; i++) put(String(i), "youtube.com", 40, {}, time(i));
  const history = { qualitySchemaVersion: 1, recent: [poll(0),
    { ...poll(1), namedBytes: 0, appBytes: 0 },
    { ...poll(2), appBytes: 0, backgroundBytes: 40 },
    { ...poll(3), downloadBytes: 39, uploadBytes: 1 },
    { ...poll(4), verified: false }, poll(7)] };
  const { publication } = catalogGaps(db, end, { history });
  assert.equal(publication.equal, 1);
  assert.equal(publication.namesChanged, 1);
  assert.equal(publication.categoriesChanged, 1);
  assert.equal(publication.measurementMismatch, 1);
  assert.equal(publication.unverified, 1);
  assert.equal(publication.detailOnly, 1);
  assert.equal(publication.recentOnly, 1);
  assert.equal(publication.recent.flowBytes, 120);
  assert.equal(publication.detail.flowBytes, 120);
  assert.equal(publication.detail.namedBytes - publication.recent.namedBytes, 40);
  assert.equal(publication.detail.appBytes - publication.recent.appBytes, 80);
  assert.doesNotMatch(JSON.stringify(publication), /youtube|\.invalid|192\.0/);
  assert.throws(() => catalogGaps(db, end, { history: { ...history, recent: [poll(0), poll(0)] } }));
});

test("receipt collisions, read limits and even small timestamp shifts cannot qualify a pair", () => {
  const p = { ...emptyBytes(), time: 60000, facts: 2, verified: true,
    flowBytes: 300, downloadBytes: 300, tcpBytes: 300 };
  const audit = (...recent) => comparePublication({ qualitySchemaVersion: 1, recent },
    new Map([[p.time, p]]), 60000, 360000);
  for (const change of [{ facts: 0 }, { facts: 1200 }, { facts: 2400 }, { facts: 1.5 },
    { verified: false }, { flowBytes: 301 }, { appBytes: 1 }]) {
    const report = audit({ ...p, ...change });
    assert.equal(report.unverified, 1);
    assert.equal(report.recent.flowBytes, 0);
    assert.equal(report.detail.flowBytes, 0);
  }
  assert.equal(audit({ ...p, tcpBytes: 200, udpBytes: 100 }).measurementMismatch, 1);
  assert.equal(audit({ ...p, facts: 3 }).measurementMismatch, 1);
  assert.equal(audit({ ...p, time: 61000 }).recentOnly, 1);
  assert.equal(audit({ ...p, time: 360000 }).recentOnly, 0);
  assert.throws(() => audit(p, { ...p, time: 61000 }));
});

test("the private review and public numeric breakdown agree without publishing names", t => {
  const { db, put } = fixture(t);
  const details = trafficDetails(null);
  for (const [name, bytes, traffic_class] of [
    ["static.dzeninfra.ru", 50, "client"], ["stats.dzen.ru", 10, "client"],
    ["test.azurefd.net", 20, "client"], ["private.example.invalid", 30, "client"],
    ["services.example.invalid", 40, "service_system"], ["radar.imgsmail.ru", 10, "client"],
  ]) {
    put(name, name, bytes, { traffic_class });
    const row = { bytes, bytes_up: 0, bytes_down: bytes, connection_host: name, traffic_class,
      client_key: "anonymous", client_ip: "192.0.2.10" };
    const app = classifyAppFamily(name);
    details.observe(row, false);
    details.identified(row, traffic_class === "client" && isClientAppMatch(name, app), app);
  }
  const result = catalogGaps(db, end);
  assert.equal(result.allBytes, 160);
  assert.equal(result.matchedBytes, 50);
  assert.deepEqual(result.top.map(row => row.name), ["private.example.invalid"]);
  const report = details.finish({ flowBytes: 160, destinations: { identifiedBytes: 160 },
    applications: { identifiedCatalogBytes: 50, consensusBytes: 0 }, trafficTypes: { typedBytes: 0 } });
  assert.equal(Object.values(report.clients)[0].catalogGaps, undefined);
  assert.doesNotMatch(JSON.stringify(report), /example\.invalid|dzeninfra|azurefd|imgsmail/);
  const { backgroundBytes, providerBytes, gapBytes } = result;
  assert.deepEqual(report.intelligence.catalogGaps, { backgroundBytes: 60, providerBytes: 20, gapBytes: 30 });
  assert.deepEqual(report.intelligence.catalogGaps, { backgroundBytes, providerBytes, gapBytes });
});

test("shared storage API names explain bytes without identifying the caller or a system task", t => {
  const { db, put } = fixture(t);
  const details = trafficDetails(null);
  for (const [name, bytes, traffic_class] of [
    ["storage.googleapis.com", 10, "client"],
    ["youtube.storage.googleapis.com", 20, "client"],
    ["content-storage-upload.googleapis.com", 30, "client"],
    ["youtube.content-storage-upload.googleapis.com", 40, "client"],
    ["system.storage.googleapis.com", 50, "service_system"],
    ["sync.content-storage-upload.googleapis.com", 60, "service_background"],
    ["private.example.invalid", 70, "client"],
  ]) {
    put(name, name, bytes, { traffic_class });
    const row = { bytes, bytes_up: 0, bytes_down: bytes, connection_host: name, traffic_class,
      client_key: "anonymous", client_ip: "192.0.2.10" };
    const app = classifyAppFamily(name);
    assert.equal(isClientAppMatch(name, app), false);
    details.observe(row, false);
    details.identified(row, false, app);
  }
  const result = catalogGaps(db, end);
  const report = details.finish({ flowBytes: 280, destinations: { identifiedBytes: 280 },
    applications: { identifiedCatalogBytes: 0, consensusBytes: 0 }, trafficTypes: { typedBytes: 0 } });
  assert.equal(result.identifiedBytes, 280);
  assert.equal(result.matchedBytes, 0);
  const { backgroundBytes, providerBytes, gapBytes } = result;
  assert.deepEqual({ backgroundBytes, providerBytes, gapBytes }, { backgroundBytes: 110, providerBytes: 100, gapBytes: 70 });
  assert.deepEqual(report.intelligence.catalogGaps, { backgroundBytes, providerBytes, gapBytes });
  assert.doesNotMatch(JSON.stringify(report), /googleapis|example\.invalid/);
});

test("shared storage detection respects label boundaries and explicit service evidence", () => {
  const bucket = name => unmatchedCatalogBucket(name, classifyAppFamily(name), "client");
  const tenant = "YOUTUBE.storage.googleapis.com.";
  assert.equal(isClientAppMatch(tenant, classifyAppFamily(tenant)), false);
  assert.equal(bucket(tenant), "providerBytes");
  assert.equal(bucket("Storage.Googleapis.Com."), "providerBytes");
  assert.equal(unmatchedCatalogBucket("storage.googleapis.com", { traffic_role: "service_system" }, "client"), "backgroundBytes");
  for (const name of ["mystorage.googleapis.com", "storage-api.googleapis.com", "storage.googleapis.com.fake.invalid",
    "content.googleapis.com", "upload.googleapis.com", "storage--download.googleapis.com",
    "cdn.storage.evil.googleapis.com", "upload-storage-upload.googleapis.com", "maps.googleapis.com",
    "upload-content-storage.googleapis.com", "content-storage-upload.googleapis.com.example.invalid",
    "fake-content-storage-upload.googleapis.com", "bucket..storage.googleapis.com"]) {
    assert.notEqual(bucket(name), "providerBytes", name);
  }
});

test("shared delivery separates provider labels from explicit service signals", t => {
  const { db, put } = fixture(t);
  const bucket = (host, type) => unmatchedCatalogBucket(host, classifyAppFamily(host), type);
  for (const host of ["static.cloudfront.net", "assets.fastly.net", "images.akamaihd.net", "b7dns9x.cloudfront.net"]) {
    assert.equal(bucket(host, "service_background"), "providerBytes");
    assert.equal(bucket(host, "service_system"), "backgroundBytes");
    assert.equal(isClientAppMatch(host, classifyAppFamily(host)), false);
  }
  for (const host of ["analytics.cloudfront.net", "dns.cloudflare.com", "ocsp.fastly.net", "dns64.cloudflare.net",
    "opendns.fastly.net", "secure-dns.cloudfront.net"]) {
    assert.equal(bucket(host, "service_background"), "backgroundBytes");
  }
  assert.notEqual(bucket("cdn.cloudfront.net.example.invalid", "client"), "providerBytes");
  put("app", "youtube.com", 100);
  put("unmatched", "example.invalid", 40);
  put("shared", "static.cloudfront.net", 30, { traffic_class: "service_background" });
  put("service", "dns.cloudflare.com", 20, { traffic_class: "service_background" });
  const result = catalogGaps(db, end);
  assert.deepEqual([result.allBytes, result.identifiedBytes, result.matchedBytes,
    result.providerBytes, result.backgroundBytes, result.gapBytes], [190, 190, 100, 30, 20, 40]);
});

test("the summary explains only balanced aggregates and keeps the release check unchanged", () => {
  const catalogGaps = { backgroundBytes: 12, providerBytes: 14, gapBytes: 9, name: "private.example.invalid" };
  const summary = { coverage: { flowBytes: 250, destinations: { identifiedBytes: 100 },
    applications: { identifiedCatalogBytes: 65 } }, intelligence: { catalogGaps } };
  const text = formatTrafficTypeSummary(summary, "en");
  assert.match(text, /Catalog review candidates — 9 bytes \(9%\)/);
  assert.doesNotMatch(text, /example\.invalid/);
  assert.match(formatTrafficTypeSummary(summary, "ru"), /Общая инфраструктура — 14 байт/);
  assert.doesNotMatch(formatTrafficTypeSummary(summary, "en", { check: true }), /review candidates/);
  for (const n of [10, 0, "9", -1, null]) {
    catalogGaps.gapBytes = n;
    assert.doesNotMatch(formatTrafficTypeSummary(summary, "en"), /review candidates/);
  }
});

test("ranking is bounded and retains the full gap denominator", t => {
  const { db, put } = fixture(t);
  for (let i = 1; i <= 101; i++) put(String(i), "test" + i + ".invalid", i);
  const result = catalogGaps(db, end);
  assert.equal(result.gapBytes, 5151);
  assert.equal(result.top.length, 100);
  assert.equal(result.top[0].bytes, 101);
  assert.equal(result.top[99].bytes, 2);
});

test("DNS needs a matching retained answer and rejects conflicting links", t => {
  const { db, put } = fixture(t);
  const name = "example.invalid";
  put("a", name, 12, { connection_host: null, dns_status: "exact", dns_qname: name,
    dns_link_id: "link", dns_link_confidence: "high" });
  const fact = JSON.parse(db.prepare("select evidence_json from traffic_facts").get().evidence_json);
  const answer = { id: "answer", ts: iso(end - 41), qtype: "A", status: "ok", event_type: "answer",
    ts_source: "source_seconds", domain: name, client_ip: fact.client_ip, answer_ip: fact.destination_ip };
  const link = { id: "link", client_ip: fact.client_ip, client_key: fact.client_key,
    domain: name, destination_ip: fact.destination_ip, destination_port: 443,
    protocol: "tcp", link_type: "exact_client_ip", confidence: "high", dns_answer_ip: fact.destination_ip,
    dns_event_ts_utc: answer.ts, flow_event_ts_utc: fact.event_ts_utc,
    evidence_json: JSON.stringify({ sample_id: "a", dns_query: answer }) };
  const insert = db.prepare("insert into traffic_dns_links values(?,?,?,?)");
  assert.equal(catalogGaps(db, end).gapBytes, 0);
  insert.run(link.id, fact.client_ip, fact.destination_ip, JSON.stringify(link));
  assert.equal(catalogGaps(db, end).gapBytes, 12);
  insert.run(link.id, fact.client_ip, fact.destination_ip, "{}");
  assert.equal(catalogGaps(db, end).gapBytes, 0);
});

test("oversized evidence is excluded and clipped windows fail closed", t => {
  const { db, put } = fixture(t);
  put("a", "example.invalid", 12, { extra: "x".repeat(65536) });
  assert.equal(catalogGaps(db, end).excludedRows, 1);
  db.exec(`with recursive seq(n) as (select 1 union all select n+1 from seq where n < 2400)
    insert into traffic_facts select n, event_ts_utc, bytes, '{}', collected_at, evidence_level
    from seq, traffic_facts where fact_id='a'`);
  assert.throws(() => catalogGaps(db, end));
});
