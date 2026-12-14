import { expect, test, type Page } from "@playwright/test";

const PAGE_BUDGET_MS = 2500;
const API_BUDGET_MS = 1500;

test("cold live API stays within its response budget", async ({ request }) => {
  const started = performance.now();
  const response = await request.get("/api/live?pageSize=5&fresh=1", { timeout: 10_000 });
  expect(response.ok()).toBeTruthy();
  expect(response.headers()["server-timing"]).toMatch(/flows;dur=.*model;dur=.*events;dur=/);
  expect(performance.now() - started).toBeLessThan(API_BUDGET_MS);
});

const pages = [
  { path: "/", nav: "Dashboard", markers: ["Internet (WAN)", "Local network (LAN)", "Client traffic today"] },
  { path: "/traffic", nav: "Flow Explorer", markers: ["Flow Explorer", "No traffic rows"] },
  { path: "/dns", nav: "DNS Query Log", markers: ["DNS Query Log", "No DNS query rows"] },
  { path: "/clients", nav: "Clients", markers: ["Device Inventory"] },
  { path: "/channels", nav: "Channels", markers: ["Runtime health"] },
  { path: "/apps", nav: "Apps", markers: ["App Families"] },
  { path: "/intelligence", nav: "Intelligence", markers: ["Destination intelligence"] },
  { path: "/health", nav: "Health Center", markers: ["Health Center"] },
  { path: "/catalog", nav: "Catalog", markers: ["Diff preview"] },
  { path: "/budget", nav: "Budget", markers: ["Device usage"] },
  { path: "/live", nav: "Live", markers: ["Client activity summary"] },
  { path: "/reports", nav: "Reports", markers: ["Privacy / Redaction Mode"] },
  { path: "/settings", nav: "Settings", markers: ["Settings"] },
];

const mobilePages = [
  { path: "/m", markers: ["GhostRoute Mobile"] },
  { path: "/m/traffic", markers: ["Flow Explorer"] },
  { path: "/m/dns", markers: ["DNS Query Log"] },
  { path: "/m/clients", markers: ["Clients"] },
  { path: "/m/channels", markers: ["Runtime health"] },
  { path: "/m/health", markers: ["Health Center", "Alarm Center"] },
  { path: "/m/live", markers: ["Live event stream", "Client activity summary"] },
  { path: "/m/apps", markers: ["App families"] },
  { path: "/m/catalog", markers: ["Catalog"] },
  { path: "/m/settings", markers: ["Routing policy"] },
];

const apiPaths = [
  "/api/dashboard",
  "/api/flows?pageSize=25",
  "/api/dns?pageSize=25",
  "/api/alarms?pageSize=25",
  "/api/clients?pageSize=25",
  "/api/health",
  "/api/catalog",
  "/api/live?pageSize=5",
  "/api/budget",
  "/api/reports/llm-safe?format=json",
  "/api/notifications",
  "/api/audit",
];

async function gotoReady(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" });
}

test.describe.configure({ mode: "default" });


for (const item of pages) {
  test(`page performance ${item.path}`, async ({ page }) => {
    const started = performance.now();
    await gotoReady(page, item.path);
    await Promise.any(item.markers.map((marker) => page.getByText(marker).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 })));
    const elapsed = performance.now() - started;
    expect(elapsed, `${item.path} rendered in ${Math.round(elapsed)}ms`).toBeLessThan(PAGE_BUDGET_MS);
  });
}

for (const item of mobilePages) {
  test(`mobile page performance ${item.path}`, async ({ browser }) => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    });
    const started = performance.now();
    await gotoReady(page, item.path);
    await Promise.any(item.markers.map((marker) => page.getByText(marker).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 })));
    const elapsed = performance.now() - started;
    expect(elapsed, `${item.path} rendered in ${Math.round(elapsed)}ms`).toBeLessThan(PAGE_BUDGET_MS);
    await page.close();
  });
}

test("rapid sidebar navigation stays responsive", async ({ page }) => {
  await gotoReady(page, "/");
  for (const item of pages.slice(1)) {
    const started = performance.now();
    const label = item.nav;
    await page.locator(".sidebar").getByRole("link", { name: new RegExp(label, "i") }).click();
    await Promise.any(item.markers.map((marker) => page.getByText(marker).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 })));
    const elapsed = performance.now() - started;
    expect(elapsed, `${item.path} navigation rendered in ${Math.round(elapsed)}ms`).toBeLessThan(item.path === "/live" ? 3000 : PAGE_BUDGET_MS);
  }
});

for (const path of apiPaths) {
  test(`api performance ${path}`, async ({ request }) => {
    const started = performance.now();
    const response = await request.get(path, { timeout: 10_000 });
    if (path.startsWith("/api/live")) expect(response.headers()["server-timing"]).toMatch(/flows;dur=.*model;dur=.*events;dur=/);
    const elapsed = performance.now() - started;
    expect(response.ok(), path).toBeTruthy();
    expect(elapsed, `${path} responded in ${Math.round(elapsed)}ms`).toBeLessThan(API_BUDGET_MS);
  });
}
