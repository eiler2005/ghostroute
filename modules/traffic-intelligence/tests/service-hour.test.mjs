import test from "node:test";
import assert from "node:assert/strict";
import { serviceClass, startServicePoll, recordService, recordUnidentifiedUdp, serviceHourReport } from "../lib/service-hour.mjs";

test("exact Apple update distribution hosts classify as updates", () => {
  for (const host of [
    "swcdn.apple.com",
    "swdownload.apple.com",
    "updates.cdn-apple.com",
    "updates-http.cdn-apple.com",
    "appldnld.apple.com",
  ]) {
    assert.equal(serviceClass(host, "connection_host"), "updates");
  }
});

test("Microsoft delivery exact/suffix and office CDN exact classify as updates", () => {
  for (const host of [
    "delivery.mp.microsoft.com",
    "tlu.dl.delivery.mp.microsoft.com",
    "windowsupdate.com",
    "au.download.windowsupdate.com",
    "officecdn-microsoft-com.akamaized.net",
  ]) {
    assert.equal(serviceClass(host, "dns_high"), "updates");
  }
});

test("cloud namespace suffixes classify as cloud", () => {
  for (const host of [
    "icloud-content.com",
    "a.b.icloud-content.com",
    "files.dropboxusercontent.com",
    "onedrive.live.com",
    "x.onedrive.live.com",
  ]) {
    assert.equal(serviceClass(host, "dns_medium"), "cloud");
  }
});

test("shared CDN suffixes classify as cdn", () => {
  for (const host of [
    "d1example.cloudfront.net",
    "a.fastly.net",
    "x.akamaihd.net",
    "y.edgesuite.net",
    "z.edgekey.net",
  ]) {
    assert.equal(serviceClass(host, "connection_host"), "cdn");
  }
});

test("case and a single trailing dot are normalized", () => {
  assert.equal(serviceClass("SWCDN.APPLE.COM.", "connection_host"), "updates");
  assert.equal(serviceClass("X.ICloud-Content.Com.", "dns_high"), "cloud");
  assert.equal(serviceClass("A.CLOUDFRONT.NET.", "dns_medium"), "cdn");
});

test("substring lookalikes, vendor roots, and general DNS endpoints stay other", () => {
  for (const host of [
    "swcdn.apple.com.example.invalid",
    "windowsupdate.com.example.invalid",
    "cloudfront.net.example.invalid",
    "apple.com",
    "microsoft.com",
    "icloud.com",
    "live.com",
    "dns.example.invalid",
    "resolver.example.invalid",
  ]) {
    assert.equal(serviceClass(host, "dns_high"), "other");
  }
});

test("URLs, IPs, and malformed names stay other", () => {
  for (const name of [
    "https://swcdn.apple.com/update",
    "swcdn.apple.com/path",
    "203.0.113.7",
    "swcdn.apple.com:443",
    "",
    ".swcdn.apple.com",
    "swcdn..apple.com",
    "swcdn.apple.com..",
    "swcdn .apple.com",
    null,
    42,
  ]) {
    assert.equal(serviceClass(name, "connection_host"), "other");
  }
});

test("proof must be one of the three qualified strings; it does not change class", () => {
  assert.equal(serviceClass("swcdn.apple.com", "dns_medium"), "updates");
  assert.equal(serviceClass("swcdn.apple.com", "dns_high"), "updates");
  for (const proof of ["guess", "DNS_HIGH", "", undefined, null]) {
    assert.equal(serviceClass("swcdn.apple.com", proof), "other");
  }
});

const first = 1800000060000;
function sample(i, start = first) {
  const time = start + i * 300000;
  const services = startServicePoll({ first: start }, time);
  recordService(services, { dns_qname: "swcdn.apple.com", destination_confidence: "dns_medium", bytes: 42 });
  recordUnidentifiedUdp(services, { bytes: 58 }, null);
  return { time, services, flowBytes: 100, namedBytes: 42, appBytes: 0, udpBytes: 58,
    signals: { fullUdpBytes: 58, fullUdpNoClientAnswerBytes: 58, fullUdpProbeBytes: 0 } };
}

test("only twelve aligned closures are eligible, with a bounded clock tolerance", () => {
  for (const offset of [0, 300000 - 30001, 3600000 + 30001, 3900000]) {
    assert.equal(startServicePoll({ first }, first + offset), undefined);
  }
  assert.ok(startServicePoll({ first }, first + 270000));
  assert.ok(startServicePoll({ first }, first + 3630000));
  assert.equal(startServicePoll({ first: first + 1 }, first + 300000), undefined);
  assert.equal(startServicePoll(null, first + 300000), undefined);
  const twelve = Array.from({ length: 12 }, (_, i) => sample(i + 1));
  assert.equal(serviceHourReport(twelve).complete, true);
  assert.equal(serviceHourReport(twelve.slice(1)).complete, false);
  const last = serviceHourReport([...twelve, sample(1, first + 3600000)]);
  assert.equal(last.polls, 1);
  assert.equal(last.catalogPolls, 0);
  assert.equal(last.medium.updates, 42);
  assert.equal(last.high.updates, 0);
  assert.equal(last.fullUdpNetworks.unknown, 58);
  assert.equal(last.unnamedBytes, 58);
});

test("inconsistent receipt, counts and untrusted network labels cannot leak into a report", () => {
  assert.throws(() => serviceHourReport([sample(1), sample(1)]));
  for (const change of [
    p => p.services.first++, p => p.services.medium.cloud = -1,
    p => p.services.fullUdpNetworks.unknown--, p => p.services.high.cdn++,
    p => p.services.fullUdpNetworks.extra = 50, p => p.services.medium.cloud = 0.1,
    p => p.services.fullUdpNetworks.apple = Infinity, p => p.services.catalog = "yes",
    p => { p.services.fullUdpNetworks.unknown = 0; p.services.fullUdpNetworks.apple = 58; },
  ]) {
    const p = sample(1);
    change(p);
    assert.throws(() => serviceHourReport([p]));
  }
});

test("service DNS, storage and shared delivery are distinct, conflicting SNI stays unassigned", () => {
  const p = startServicePoll({ first }, first + 300000);
  for (const [name, sni] of [["a.apple-dns.net"], ["a.icloud.apple.com"], ["x.fastly.net"],
    ["swcdn.apple.com","other.example.invalid"]]) {
    recordService(p, { dns_qname: name, sni, bytes: 1, destination_confidence: "dns_high" });
  }
  assert.deepEqual(p.medium, { updates: 0, cloud: 1, cdn: 1, serviceDns: 1, other: 1 });
  recordUnidentifiedUdp(p, { bytes: 8 }, { lookup: () => "not-a-network" });
  assert.equal(p.fullUdpNetworks.unknown, 8);
});

test("an absolute DNS name matches SNI while non-strings and ambiguous suffixes stay unassigned", () => {
  const p = startServicePoll({ first }, first + 300000);
  const base = { destination_confidence: "dns_high", bytes: 42, dns_qname: "SWCDN.APPLE.COM." };
  recordService(p, { ...base, sni: "swcdn.apple.com" });
  assert.equal(p.high.updates, 42);
  for (const sni of [123, "swcdn.apple.com..", "spoof.swcdn.apple.com"]) recordService(p, { ...base, sni });
  recordService(p, { ...base, dns_qname: null });
  assert.equal(p.medium.other, 168);
  assert.equal(serviceClass("unrelated.cdn-apple.com", "dns_medium"), "other");
  assert.equal(serviceClass("a.swcdn.apple.com", "dns_medium"), "other");
});
