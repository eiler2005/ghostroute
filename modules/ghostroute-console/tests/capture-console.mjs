#!/usr/bin/env node
// From app/ after npm run build and node scripts/prepare-e2e-server.mjs:
// node ../tests/capture-console.mjs
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const app = resolve(import.meta.dirname, "../app");
const require = createRequire(resolve(app, "package.json"));
const { chromium, webkit, devices } = require("playwright");
const Database = require("better-sqlite3");
// Capture the same full evening of fixture traffic, including when run near midnight.
const tmp = mkdtempSync(resolve(realpathSync(tmpdir()), "console-preview-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const data = resolve(tmp, "data/gui-test");
const clock = "data:text/javascript," + encodeURIComponent(
  'import { mock } from "node:test"; mock.timers.enable({ apis:["Date"], now: Date.parse("2026-03-16T20:45:00Z") });'
);
const env = {
  NEXT_TELEMETRY_DISABLED: "1", GHOSTROUTE_CONSOLE_DATA_DIR: data,
  GHOSTROUTE_CONSOLE_VPS_QUOTA_GB: "1024", GHOSTROUTE_CONSOLE_LTE_QUOTA_GB: "50",
  GHOSTROUTE_CONSOLE_BILLING_RESET_DAY: "1",
};
execFileSync(process.execPath, ["--import", clock, "scripts/seed-gui-test-db.mjs"], { cwd: app, env });
const file = resolve(data, "ghostroute.db");
const images = resolve(app, "../docs/images");
const host = "127.0.0.1";

// Never accept a data directory, endpoint, or browser session from the caller.
assert.equal(realpathSync(file), file);
const db = new Database(file, { readonly: true, fileMustExist: true });
try {
  for (const [table, marker] of [
    ["snapshots", "source = 'test-seed'"],
    ["flow_sessions", "id like 'test-seed:%' and source_kind = 'local-test-seed'"],
    ["events", "event_id like 'test-seed:%'"],
    ["dns_query_log", "id like 'test-seed:%'"],
  ]) {
    const { total, seeded } = db.prepare("select count(*) total, count(case when " + marker + " then 1 end) seeded from " + table).get();
    assert(total > 0 && total === seeded, "Only GUI fixtures can be captured");
  }
} finally {
  db.close();
}

const probe = createServer().listen(0, host);
await once(probe, "listening");
const port = String(probe.address().port);
await new Promise(resolve => probe.close(resolve));
const origin = "http://" + host + ":" + port;
const server = spawn(process.execPath, ["--import", clock, ".next/standalone/server.js"], {
  cwd: app, stdio: ["ignore", "pipe", "inherit"],
  env: { ...env, HOSTNAME: host, PORT: port, NODE_ENV: "production" },
});
const running = () => server.pid && server.exitCode === null && server.signalCode === null;

async function capture(mobile) {
  const browser = await (mobile ? webkit : chromium).launch();
  try {
    const page = await browser.newPage({
      ...(mobile ? devices["iPhone 15"] : { viewport: { width: 1440, height: 1100 } }),
      deviceScaleFactor: 1, serviceWorkers: "block",
    });
    await page.route("**/*", route => running() && new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await page.goto(origin, { waitUntil: "networkidle" });
    assert.equal(new URL(page.url()).pathname, mobile ? "/m" : "/");
    await page.getByRole("heading", { name: "Top destinations", exact: true }).waitFor();
    await page.getByRole("heading", { name: "Internet (WAN)", exact: true }).waitFor();
    await page.getByRole("heading", { name: "Local network (LAN)", exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (!mobile) assert.equal(await page.locator(".workspace-source").innerText(), "Local test data");

    // Substitute neutral captions in the browser. The UI, metrics and graphs are unmodified.
    const height = await page.evaluate(mobile => {
      const clients = document.querySelectorAll(mobile
        ? '.mobile-row[href^="/m/clients?"] strong'
        : ".dashboard-rank-card:first-child .rank-title strong");
      const destinations = document.querySelectorAll(mobile
        ? ".mobile-destinations .mobile-row strong"
        : ".dashboard-destinations .rank-title strong");
      if (clients.length !== 5 || destinations.length !== 5) throw Error("Unexpected rankings");
      const names = ["Phone 01", "Laptop 02", "Console 03", "Phone 04", "Tablet 05"];
      const domains = ["video", "chat", "photos", "store", "static"];
      clients.forEach((el, i) => {
        if (!el.textContent.startsWith("Test/")) throw Error("Expected fixture devices");
        el.textContent = names[i];
      });
      destinations.forEach((el, i) => {
        // The catalog tests also seed two exact, synthetic product names.
        if (!el.textContent.endsWith(".test.invalid") &&
            !["fixture.telegram.org", "fixture.instagram.com"].includes(el.textContent)) throw Error("Expected fixture domains");
        el.textContent = domains[i] + ".example";
      });
      const bottom = destinations[0].closest("section").getBoundingClientRect().bottom;
      return Math.ceil(bottom) + (mobile ? 12 + document.querySelector(".mobile-dock").offsetHeight : 14);
    }, mobile);
    await page.setViewportSize({ width: page.viewportSize().width, height });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const png = await page.screenshot({ animations: "disabled" });
    assert(await page.evaluate(() => {
      const visible = Array.from(document.querySelectorAll("body *"))
        .filter(el => el.childElementCount === 0 && el.getBoundingClientRect().top < innerHeight && el.offsetHeight)
        .map(el => el.innerText).join(" ");
      return !/Test\/|\.invalid|\b(?:\d+\.){3}\d+\b|https?:\/\//i.test(visible)
        && document.documentElement.scrollWidth <= innerWidth;
    }), "Unexpected content or layout overflow");
    await page.goto(origin + (mobile ? "/m/clients" : "/clients") +
      "?period=week&client=test-iphone-heavy" + (mobile ? "&usageView=domains" : ""),
      { waitUntil: "networkidle" });
    const usage = page.locator("#client-usage");
    await usage.getByRole("region", { name: "Flow coverage" }).waitFor();
    assert.match(await usage.locator("h2").innerText(), /^Traffic for Test\//);
    await usage.getByRole("list", { name: mobile ? "Domains" : "Applications" }).waitFor();
    assert(!/\b(?:\d+\.){3}\d+\b|https?:\/\//i.test(await usage.innerText()));
    assert(await usage.evaluate(el => el.scrollWidth <= el.clientWidth));
    const client = await usage.screenshot({ animations: "disabled" });
    assert(running());
    return { png, client };
  } finally {
    await browser.close();
  }
}

try {
  await new Promise((ready, fail) => {
    const timeout = setTimeout(() => fail(new Error("Standalone startup timed out")), 15_000);
    server.once("exit", () => { clearTimeout(timeout); fail(new Error("Standalone server exited")); });
    server.once("error", fail);
    server.stdout.on("data", chunk => {
      if (/Ready in/.test(chunk)) { clearTimeout(timeout); ready(); }
    });
  });
  const desktop = await capture(false);
  const mobile = await capture(true);
  mkdirSync(images, { recursive: true });
  writeFileSync(resolve(images, "console-desktop.png"), desktop.png);
  writeFileSync(resolve(images, "console-mobile.png"), mobile.png);
  writeFileSync(resolve(images, "client-apps.png"), desktop.client);
  writeFileSync(resolve(images, "client-domains.png"), mobile.client);
} finally {
  if (running()) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
}
