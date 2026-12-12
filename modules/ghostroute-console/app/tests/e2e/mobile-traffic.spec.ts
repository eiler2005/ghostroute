import { test, expect } from "@playwright/test";

test("mobile home ranks the same daily client amounts as Clients", async ({ page, request }, testInfo) => {
  const response = await request.get("/api/clients?period=today&trafficClass=all&pageSize=100");
  expect(response.ok()).toBe(true);
  const { clients } = await response.json();
  await page.goto("/m");
  const card = page.locator(".mobile-card").filter({ has: page.getByRole("heading", { name: "Top clients", exact: true }) });
  await expect(card).toContainText("Today");
  await expect(card.locator(".mobile-row")).toHaveCount(Math.min(5, clients.filter((row: any) => row.total_bytes > 0).length));
  await expect(card.locator(".mobile-row").first()).toBeVisible();
  for (const row of await card.locator(".mobile-row").all()) {
    const href = await row.getAttribute("href");
    const id = new URL(href!, "http://fixture.invalid").searchParams.get("client");
    const client = clients.find((candidate: any) => String(candidate.id) === id);
    expect(client, "mobile client must belong to the daily Clients window").toBeTruthy();
    const total = Number(client.total_bytes || 0);
    const expected = total >= 1024 ** 3 ? `${(total / 1024 ** 3).toFixed(2)} GB`
      : total >= 1024 ** 2 ? `${(total / 1024 ** 2).toFixed(1)} MB`
      : total >= 1024 ? `${(total / 1024).toFixed(1)} KB` : `${total} B`;
    await expect(row.locator("b")).toHaveText(expected);
  }
  await page.screenshot({ path: testInfo.outputPath("mobile-daily-traffic.png"), fullPage: true });
});

test("mobile app evidence declares an amount above measured device traffic", async ({ page }) => {
  await page.goto("/m/apps?client=test-office-tablet");
  await expect(page.getByRole("status").filter({ hasText: "Evidence exceeds measured window traffic" })).toBeVisible();
});

test("mobile flow and live activity links open the first measured session", async ({ page, request }) => {
  const { flows } = await (await request.get("/api/flows?pageSize=10")).json();
  expect(flows.length).toBeGreaterThan(0);
  for (const path of ["/m/traffic", "/m/live"]) {
    await page.goto(path);
    const first = page.locator("a.mobile-row[href^='/traffic/']").first();
    await expect(first).toHaveAttribute("href", `/traffic/${encodeURIComponent(flows[0].id)}`);
    await first.click();
    await expect(page.getByRole("heading", { name: "Why this route?", exact: true })).toBeVisible();
  }
});

test("mobile Home search opens flows and filtered pages keep the same session ordering", async ({ page, request }) => {
  await page.goto("/m");
  await page.getByRole("searchbox").fill("Heavy");
  await page.getByRole("button", { name: "Go", exact: true }).click();
  await expect(page).toHaveURL(/\/m\/traffic\?search=Heavy/);
  const query = "search=Heavy&route=VPS&pageSize=1";
  await page.goto(`/m/traffic?${query}`);
  for (const number of [1, 2]) {
    if (number === 2) await page.getByRole("link", { name: "Next", exact: true }).click();
    const { flows, total } = await (await request.get(`/api/flows?${query}&page=${number}`)).json();
    await expect(page.getByRole("searchbox")).toHaveValue("Heavy");
    await expect(page.locator("select[name=route]")).toHaveValue("VPS");
    await expect(page.locator(".mobile-card-title p")).toHaveText(`${total} rows`);
    await expect(page.locator("a.mobile-row")).toHaveAttribute("href", `/traffic/${encodeURIComponent(flows[0].id)}`);
  }
  await page.goto("/m/traffic?trafficClass=service_background");
  const { total } = await (await request.get("/api/flows?trafficClass=service_background&pageSize=10")).json();
  await expect(page.locator(".mobile-card-title p")).toHaveText(`${total} rows`);
});

test("mobile device selection and DNS mode keep active search filters", async ({ page }) => {
  await page.goto("/m/clients");
  await page.getByRole("searchbox").fill("Office");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Apply" }).click();
  await page.locator("a.mobile-row").first().click();
  await expect(page.getByRole("searchbox")).toHaveValue("Office");
  await expect(page.getByRole("checkbox")).toBeChecked();
  await page.goto("/m/apps?search=Office");
  await page.locator("a.mobile-row").first().click();
  await expect(page.getByRole("searchbox")).toHaveValue("Office");
  await page.getByRole("link", { name: "Include service DNS" }).click();
  await expect(page.getByRole("searchbox")).toHaveValue("Office");
  await expect(page.getByRole("link", { name: "Hide service DNS" })).toBeVisible();
});
