import assert from "node:assert/strict";
import test from "node:test";
import { classifyAppFamily, isClientAppMatch } from "../modules/traffic-intelligence/lib/app-family.mjs";
import { pilotFamily } from "../modules/traffic-intelligence/lib/pilot-catalog.mjs";

test("the pilot preserves existing eligible matches", () => {
  for (const host of ["www.youtube.com", "r1.googlevideo.com", "meet.google.com",
    "www.netflix.com", "my.konami.net.edgekey.net", "chat.signal.org"]) {
    const app = classifyAppFamily(host);
    assert.ok(isClientAppMatch(host, app), host);
    assert.equal(pilotFamily(host), app.app_family, host);
  }
});

test("reviewed additions apply only during the pilot", () => {
  for (const [family, hosts] of [
    ["YouTube", ["youtubekids.com", "www.youtubekids.com"]],
    ["Disney+", ["disneyplus.com", "www.disneyplus.com"]],
    ["SoundCloud", ["soundcloud.com", "www.soundcloud.com"]],
    ["PlayStation", ["playstation.com", "www.playstation.com", "store.playstation.com"]],
    ["Xbox", ["xbox.com", "www.xbox.com", "gamepass.com"]],
    ["Riot Games", ["leagueoflegends.com", "www.leagueoflegends.com", "playvalorant.com", "www.playvalorant.com"]],
  ]) {
    for (const host of hosts) {
      assert.equal(isClientAppMatch(host, classifyAppFamily(host)), false, host);
      assert.equal(pilotFamily(host), family, host);
      assert.equal(pilotFamily(host.toUpperCase() + "."), family, host);
      assert.equal(pilotFamily("ads." + host), null, host);
      assert.equal(pilotFamily(host + ".invalid"), null, host);
      assert.equal(pilotFamily("x" + host), null, host);
    }
  }
});

test("ambiguous hosts, background services, hints and malformed inputs remain unassigned", () => {
  for (const name of ["d1.cloudfront.net", "shared.akamaihd.net", "cdn.example.invalid",
    "analytics.reddit.com", "telemetry.signal.org", "ads.vk.com", "metrics.disneyplus.com",
    "ads.playstation.com", "d.maps.googleapis.com", "x.my.konami.net.edgekey.net",
    "198.51.100.10", "2001:db8::1", "STUN", "https://xbox.com", "xbox.com..",
    "www.soundcloud.com/path", "example.invalid", "", null, undefined, {provider: "netflix"}]) {
    assert.equal(pilotFamily(name), null, String(name));
  }
});
