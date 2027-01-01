import { expect, test } from "@playwright/test";

const pages = ["/", "/traffic", "/dns", "/intelligence", "/clients", "/apps", "/health", "/catalog", "/budget", "/live", "/reports", "/settings"];
const mobileRedirects: Record<string, string> = {
  "/": "/m",
  "/traffic": "/m/traffic",
  "/dns": "/m/dns",
  "/clients": "/m/clients",
  "/apps": "/m/apps",
  "/health": "/m/health",
  "/live": "/m/live",
  "/catalog": "/m/catalog",
  "/settings": "/m/settings",
};

test.describe("Traffic Intelligence through the mobile proxy", () => {
  test.use({ javaScriptEnabled: false, baseURL: "http://127.0.0.1:3218" });

  test("opens prepared profile apps and domains with only the initial mobile styles", async ({ page, isMobile }) => {
    test.skip(!isMobile, "Mobile first paint");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.route("**/*", route => route.request().resourceType() === "stylesheet" ? route.abort() : route.continue());
    await page.goto("/m/clients?client=fixture-profile-C");
    await expect(page.locator("style[data-ghostroute-mobile-critical]")).toHaveCount(1);
    const card = page.getByRole("region", { name: "Client usage" });
    const metrics = card.getByRole("group", { name: "Traffic measurements" });
    // One IP-only connection contributes to the profile total alone.
    await expect(metrics).toContainText(/Observed connections\s*1,235/);
    await expect(metrics).toContainText(/With a domain\s*1,234/);
    await expect(metrics).toHaveCSS("display", "grid");
    await expect(metrics).toHaveCSS("grid-template-columns", /^\d+(?:\.\d+)?px$/);
    const fits = () => card.evaluate(async el => {
      await document.fonts.ready;
      return el.scrollWidth <= el.clientWidth + 1;
    });
    await expect.poll(fits).toBe(true);
    await card.getByRole("link", { name: /Google Meet/ }).click();
    const domains = card.getByRole("list", { name: "Domains" });
    await expect(domains.getByRole("listitem")).toHaveCount(1);
    await expect(domains).toContainText("meet.google.com");
    await expect(domains).toContainText("1,234 connections");
    await expect.poll(fits).toBe(true);
  });

  test("keeps all four named traffic segments on first paint", async ({ page, isMobile }) => {
    test.skip(!isMobile, "Mobile first paint");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.route("**/_next/static/**/*.css", route => route.abort());
    await page.goto("/m/traffic");
    await expect(page.locator("style[data-ghostroute-mobile-critical]")).toHaveCount(1);
    const named = page.getByRole("region", { name: "Traffic with a verified name · 600 B" });
    const bar = named.locator("div[aria-hidden]");
    await expect(bar).toHaveCSS("display", "flex");
    const parts = await bar.locator("[data-group]").evaluateAll(elements => elements.map(el => ({
      share: el.getBoundingClientRect().width / el.parentElement!.getBoundingClientRect().width,
      color: getComputedStyle(el).backgroundColor,
    })));
    expect(parts).toHaveLength(4);
    expect(new Set(parts.map(part => part.color)).size).toBe(4);
    for (const [i, share] of [0.75, 0.15, 0.075, 0.025].entries()) {
      expect(parts[i].share).toBeCloseTo(share, 2);
      expect(parts[i].color).not.toBe("rgba(0, 0, 0, 0)");
      await expect(named.locator("dt [data-group]").nth(i)).toBeVisible();
      await expect(named.locator("dt [data-group]").nth(i)).toHaveCSS("background-color", parts[i].color);
    }
    expect(await named.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });
});

test.describe("Release Quality", () => {
  test.use({ javaScriptEnabled: false, baseURL: "http://127.0.0.1:3218" });

  test("keeps warnings and history independent of flow filters", async ({ page, isMobile }, testInfo) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(`${isMobile ? "/m/traffic" : "/traffic"}?search=unmatched-traffic-fixture`);
    const report = page.getByRole("region", { name: "Release Quality" });
    await expect(report.getByRole("status")).toContainText("Apps · Confirmed drop · Warning · Drop 11 pp · Traffic mix changed");
    const hour = report.locator('[data-native-hour="finished"]');
    await expect(hour).toBeVisible();
    await expect(hour).toContainText("DNS + TLS trial · abcd1234");
    await expect(hour).toContainText("standard collection restored · Verified 12/12");
    await expect(hour).toContainText("Partial observations · DNS 2 · TLS 1");
    await expect(report.locator("header")).toContainText("Below minimum");
    await expect(report.locator("header")).toContainText("Fresh");
    const volume = report.locator("[data-observed-volume]");
    await expect(volume.getByRole("heading", { name: "Observed flows" })).toBeVisible();
    await expect(volume).toContainText("37/288 polls");
    await expect(volume.locator("dd")).toHaveText(["11.6 KB · 99.17%", "100 B", "6.4 KB · 55%", "4.8 KB · 75%"]);
    await expect(volume).toContainText("Polls excluded from release checks · 1");
    expect(await volume.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const mix = report.locator('[data-quality-mix="1"]');
    await expect(mix).toBeVisible();
    await expect(mix.getByRole("heading", { name: "Named traffic" })).toBeVisible();
    await expect(mix).toContainText("24h · Whole network · 36/288 polls");
    for (const [key, label, amount] of [
      ["apps", "Apps", "4.7 KB · 81%"],
      ["shared", "Shared infrastructure / CDN", "600 B · 10.17%"],
      ["background", "Background services", "211 B · 3.58%"],
      ["other", "Other named traffic", "310 B · 5.25%"],
    ]) {
      const row = mix.locator(`[data-bucket="${key}"]`);
      await expect(row.locator("dt")).toHaveText(label);
      await expect(row.locator("dd")).toHaveText(amount);
    }
    await expect(mix.locator(".mix-bar span")).toHaveCount(4);
    expect(await mix.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const summary = report.locator("summary").first();
    await expect(summary).toContainText("Latest polls (9) · Domains 60% · Apps 75%");
    await summary.press("Enter");
    await expect(report.getByText("Integrity · Pass", { exact: true })).toBeVisible();
    await expect(report.getByText(/Excluding background and shared infrastructure · 96\.77%/)).toBeVisible();
    await expect(report.getByText("fixture-1 → fixture-2")).toBeVisible();
    await expect(report.getByText("Domains 0 pp · Apps -9 pp")).toBeVisible();
    await report.getByText("Release history", { exact: true }).click();
    await expect(report.getByText(/Rollback candidate fixture-1/)).toBeVisible();
    await expect(report.getByText("Last check · Below minimum · Comparable observations")).toBeVisible();
    await expect(report.getByText("Processing · 1.2 s", { exact: true })).toBeVisible();
    const periods = report.locator(".quality-period");
    await expect(periods.locator("summary b")).toHaveText(["24h", "7d", "14d", "30d", "90d"]);
    await expect(periods.first().locator("[data-quality-mix]")).toHaveCount(0);
    // The static proxy must receive the full SVG text even without React.
    const markers = await report.locator("line[data-event]").evaluateAll(lines =>
      lines.map(line => ({ kind: line.getAttribute("data-event"), text: line.querySelector("title")?.textContent })));
    expect(markers.length).toBeGreaterThan(0);
    for (const { kind, text } of markers) {
      expect(text?.split(" · ")[0]).toBe(kind);
      expect(text).toMatch(/ · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    for (const [index, period] of (await periods.all()).entries()) {
      await period.locator("summary").click();
      if (index > 0) {
        const periodMix = period.locator(`[data-quality-mix="${[1, 7, 14, 30, 90][index]}"]`);
        await expect(periodMix).toBeVisible();
        await expect(periodMix.locator("[data-bucket]")).toHaveCount(4);
        await expect(periodMix.locator('[data-bucket="shared"]')).toContainText("600 B · 10.17%");
        expect(await periodMix.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }
      await expect(period.getByRole("img")).toHaveCount(4);
      await expect(period.getByText(/Excluding background and shared infrastructure · 93\.91%/)).toBeVisible();
      for (const key of ["appTotal", "unknownShare", "infrastructureShare", "completeness", "collectorShare", "processingMs"]) {
        await expect(period.locator(`path[data-metric=${key}]`)).toHaveCount(1);
      }
      await expect(period.locator("path[data-metric=applications]")).toHaveAttribute("d", /^M[^M]+M/);
      await period.locator("summary").click();
    }
    await report.getByText("Recent events").click();
    await expect(report.getByText(/Activated · fixture-2/)).toBeVisible();
    await expect(report.getByText(/Recovered · Domains/)).toBeVisible();
    await report.getByText("Component versions").click();
    await expect(report.getByText("catalog-2")).toBeVisible();
    expect(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await report.screenshot({ path: testInfo.outputPath("release-quality.png") });
  });
});

test.describe("Release Quality in Russian", () => {
  test.use({ javaScriptEnabled: false, baseURL: "http://127.0.0.1:3218", locale: "ru-RU" });
  test("renders through the mobile proxy without external CSS", async ({ page, isMobile }) => {
    test.skip(!isMobile, "Mobile first paint");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.route("**/_next/static/**/*.css", route => route.abort());
    await page.goto("/m/traffic");
    const report = page.getByRole("region", { name: "Качество релиза" });
    await expect(report).toHaveAttribute("lang", "ru");
    await expect(report.locator('[data-native-hour="finished"]')).toContainText(
      "штатный сбор восстановлен · Подтверждено 12/12");
    await expect(report.getByRole("status")).toContainText("Падение подтверждено");
    const volume = report.locator("[data-observed-volume]");
    await expect(volume.getByRole("heading", { name: "Наблюдаемые потоки" })).toBeVisible();
    await expect(volume).toContainText("37/288 опросов");
    await expect(volume).toContainText("Без детализации");
    expect(await volume.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const mix = report.locator('[data-quality-mix="1"]');
    await expect(mix.getByRole("heading", { name: "Трафик с доменом" })).toBeVisible();
    await expect(mix.locator("dl")).toHaveCSS("display", "grid");
    await expect(mix.locator(".mix-bar")).toHaveCSS("display", "flex");
    await expect(mix.locator('[data-bucket="shared"]')).toContainText("Общие сети и CDN");
    await expect(mix.locator('[data-bucket="shared"] dd')).toHaveText("600 B · 10,17 %");
    await expect(mix.locator('[data-bucket="background"] dd')).toHaveText("211 B · 3,58 %");
    expect(await mix.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await report.locator("summary").first().click();
    await expect(report.locator(".quality-checks")).toHaveCSS("display", "grid");
    await expect(report.locator('[data-quality="pass"]').first()).toHaveCSS("color", "rgb(98, 230, 188)");
    await report.getByText("90 дн.", { exact: true }).click();
    await expect(report.getByRole("img")).toHaveCount(4);
    await expect(report.getByRole("img", { name: /Обработка/ })).toBeVisible();
    expect(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });
});

test.describe("Traffic Intelligence", () => {
  test("shows network UDP estimates in Russian", async ({ page, isMobile }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "language", { value: "ru-RU" }));
    await page.goto(isMobile ? "/m/traffic" : "/traffic");
    const udp = page.getByTestId("udp-service-estimate");
    await expect(udp).toHaveAttribute("lang", "ru");
    await expect(udp).toContainText("Вероятные UDP-сервисы · средняя уверенность");
    await expect(udp).toContainText("по всей сети");
  });

  test("shows the all-LAN diagnosis and native details without client bundles", async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
    let blockedScripts = 0;
    await page.route("**/*", route => {
      if (route.request().resourceType() !== "script") return route.continue();
      blockedScripts++;
      return route.abort();
    });
    const filter = "unmatched-traffic-fixture";
    await page.goto(`${isMobile ? "/m/traffic" : "/traffic"}?search=${filter}`);
    await expect(page.locator("input[name='search']").first()).toHaveValue(filter);
    expect(blockedScripts).toBeGreaterThan(0);
    const card = page.getByRole("region", { name: "Traffic Intelligence" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("All LAN observations");
    const udp = card.getByTestId("udp-service-estimate");
    await expect(udp).toContainText("Possible UDP services · medium confidence");
    await expect(udp).toContainText("Network-wide estimate");
    await expect(udp.locator("dl > div")).toHaveText(["Zoom80 B", "Teams40 B"]);
    await expect(card.locator("time").first()).toBeVisible();
    await expect(card.getByText("Current", { exact: true })).toBeVisible();
    await expect(card).toContainText("9 of 9 polls");
    for (const [label, value] of [["Verified names (H/F)", "60%"], ["Catalog apps among named (A/H)", "75%"],
      ["Catalog apps (all traffic)", "45%"], ["Typed (high + medium)", "60%"], ["P2P / Torrents (medium)", "10%"],
      ["All estimates (low)", "15%"], ["Unknown type", "25%"], ["Possible P2P video (low)", "12%"]]) {
      await expect(card.locator("dl > div").filter({ hasText: label }).getByText(value, { exact: true })).toBeVisible();
    }
    const named = card.getByRole("region", { name: "Traffic with a verified name · 600 B" });
    await expect(named).toBeVisible();
    await expect(named.locator("dl > div")).toHaveText([
      "Catalog apps450 B · 75%", "Shared infrastructure / CDN90 B · 15%",
      "Background and system45 B · 7.5%", "Other named traffic15 B · 2.5%",
    ]);
    const segment = named.locator('div[aria-hidden] [data-group="shared"]');
    await expect(named.locator("dl > div").first()).toHaveCSS("flex-direction", "row");
    const labels = await named.locator("dt").evaluateAll(items => items.map(el => el.getBoundingClientRect().left));
    expect(new Set(labels.map(Math.round)).size).toBe(isMobile ? 1 : 2);
    await expect(segment).toBeVisible();
    expect(await segment.evaluate(el => el.getBoundingClientRect().width / el.parentElement!.getBoundingClientRect().width))
      .toBeCloseTo(0.15, 2);
    const breakdown = card.locator("details").filter({ hasText: "Type breakdown" });
    await expect(breakdown).not.toHaveAttribute("open");
    await breakdown.getByText("Type breakdown").click();
    await expect(breakdown).toHaveAttribute("open", "");
    await expect(breakdown.getByText("Low 120 B", { exact: true })).toBeVisible();
    await expect(card).toContainText("100 B medium confidence · 30 B low confidence");
    await expect(breakdown.getByText("Possible peer transfer", { exact: true })).toBeVisible();
    const transfers = breakdown.getByRole("listitem").filter({ hasText: "P2P / Torrents" });
    await expect(transfers.getByText("Medium 100 B", { exact: true })).toBeVisible();
    await expect(breakdown.getByText("High 300 B", { exact: true })).toBeVisible();
    await expect(card).toContainText("Unknown app");
    await expect(card).toContainText("Download 760 B · Upload 240 B");
    await card.getByText("Unnamed destinations by network", { exact: true }).click();
    const networks = card.getByRole("list", { name: "Unnamed destinations by network" });
    await expect(networks).toContainText("Download 140 B · Upload 40 B");
    await expect(networks).not.toContainText(/YouTube|test-iphone-heavy/i);
    await card.getByText("Selected full VPS traffic", { exact: true }).click();
    await expect(card.getByText("Unnamed UDP", { exact: true })).toBeVisible();
    await card.getByText("Collector diagnostics", { exact: true }).click();
    await expect(card.getByText("9 of 9 name-reader slots completed · 0 skipped · 0 missing")).toBeVisible();
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect(card).not.toContainText(/release requirements|release approval/i);
  });

  test("opens the latest type and network evidence only for the selected client", async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
    const path = isMobile ? "/m/clients" : "/clients";
    await page.goto(path + "?client=test-iphone-heavy&period=week&usageView=domains");
    const usage = page.getByRole("region", { name: "Client usage" });
    await expect(usage.getByRole("link", { name: /^Domains/ })).toHaveAttribute("aria-current", "page");
    const latest = usage.getByRole("region", { name: "Latest sampled traffic" });
    await expect(latest.getByText("Shared infrastructure / CDN", { exact: true })).toHaveCount(0);
    await expect(page.getByTestId("udp-service-estimate")).toHaveCount(0);
    await expect(latest).toContainText("250 B sampled. Independent of the selected period and filters.");
    await expect(latest.locator("dl > div").filter({ hasText: "Unknown app" }).locator("dd")).toHaveText("160 B");
    await latest.getByText("Traffic types", { exact: true }).click();
    const types = latest.getByRole("list", { name: "Traffic types" });
    await expect(types).toContainText("Video streaming");
    await expect(types).toContainText(/high confidence/i);
    await latest.getByText("Unnamed destinations by network", { exact: true }).click();
    const networks = latest.getByRole("list", { name: "Unnamed destinations by network" });
    await expect(networks).toContainText("Download 60 B · Upload 20 B");
    await expect(networks).not.toContainText(/YouTube|Cloudflare/);
    expect(await usage.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

    await page.goto(path + "?client=test-home-reality-estimated&period=week");
    await expect(usage.getByRole("heading", { name: /Home Reality Estimated/ })).toBeVisible();
    await expect(latest).toHaveCount(0);
  });
});

function parseByteText(value: string) {
  const match = value.replace(/,/g, "").match(/([0-9]+(?:\.[0-9]+)?)\s*(B|KB|MB|GB|TB)/i);
  if (!match) return 0;
  const units: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Number(match[1]) * (units[match[2].toUpperCase()] || 1);
}

for (const path of pages) {
  test(`renders ${path}`, async ({ page, isMobile }) => {
    await page.goto(path);
    if (isMobile && mobileRedirects[path]) await expect(page).toHaveURL(new RegExp(`${mobileRedirects[path]}(?:\\?|$)`));
    await expect(page.getByText("GhostRoute").first()).toBeVisible();
    await expect(page.getByText("Loading console state")).toHaveCount(0);
    await expect(page.locator("body")).not.toHaveText("");
  });
}

test("report preview keeps real and sanitized fields aligned", async ({ page }) => {
  await page.goto("/reports?desktop=1");
  await expect(page.getByRole("heading", { name: "Privacy / Redaction Mode" })).toBeVisible();
  const panels = page.locator(".redaction-grid section");
  await expect(panels).toHaveCount(2);
  const realFields = panels.nth(0).locator('.detail-row strong');
  const safeFields = panels.nth(1).locator('.detail-row strong');
  if ((await realFields.nth(1).innerText()).includes('.')) {
    await expect(safeFields.nth(1)).not.toHaveText(await realFields.nth(1).innerText());
  }
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(await realFields.nth(2).innerText())) {
    await expect(safeFields.nth(2)).toHaveText(/^ip-/);
  }
  for (const panel of await panels.all()) {
    await expect(panel.locator(".detail-row")).toHaveCount(4);
    for (const field of ["Client", "Domain", "IP", "Rule"]) {
      await expect(panel.getByText(field, { exact: true })).toBeVisible();
    }
  }
  await expect(page.getByRole("link", { name: "JSON", exact: true })).toHaveAttribute("href", "/api/reports/llm-safe?format=json");
});

test("filters are visible and stable", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/traffic?desktop=1" : "/traffic");
  await expect(page.locator("select[name='period']")).toBeVisible();
  await expect(page.locator("select[name='route']")).toBeVisible();
  await expect(page.locator("select[name='confidence']")).toBeVisible();
  await expect(page.locator("select[name='trafficClass']")).toBeVisible();
  await expect(page.locator("input[name='search']")).toBeVisible();
});

test("today-only pages ignore stale month period filters", async ({ page, isMobile }) => {
  const cases = isMobile
    ? [
        { path: "/m/traffic?period=month", heading: "Flow Explorer", rows: ".mobile-list .mobile-row" },
        { path: "/m/dns?period=month", heading: "DNS Query Log", rows: ".mobile-list .mobile-row" },
        { path: "/m/live?period=month", heading: "Live event stream", rows: ".mobile-list .mobile-row" },
      ]
    : [
        { path: "/traffic?period=month", heading: "Flow Explorer", rows: ".flow-events-table tbody tr" },
        { path: "/dns?period=month", heading: "DNS Query Log", rows: ".dns-events-table tbody tr" },
        { path: "/live?period=month", heading: "Live event stream", rows: ".client-activity-table tbody tr" },
      ];

  for (const item of cases) {
    await page.goto(item.path);
    await expect(page.getByRole("heading", { name: item.heading }).first()).toBeVisible();
    await expect(page.locator(item.rows).first()).toBeVisible();
    await expect(page.locator("a[href*='period=month']")).toHaveCount(0);
    if (!isMobile) await expect(page.locator("select[name='period']")).toHaveValue("today");
  }
});

test("dashboard shows traffic analytics in English", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/?desktop=1" : "/");
  await expect(page.getByRole("heading", { name: "Client traffic today" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Top clients" }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Top destinations" }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "VPS traffic this month" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "LTE reserve (mobile internet)" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Traffic usage" })).toHaveCount(0);
  await expect(page.locator(".chart-legend .legend-vps").first()).toContainText("Via VPS");
  await expect(page.locator("body")).not.toContainText("Трафик");
});

test("channel traffic is visible with its coverage context", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Traffic by channel" })).toBeVisible();
  await expect(page.locator('p').filter({ hasText: /Client (?:traffic )?evidence.*(?:incomplete|estimat)/i })).toBeVisible();
});

test("dashboard rankings hide pseudo clients and keep destinations populated", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/?desktop=1" : "/");
  await expect(page.getByRole("heading", { name: "Top destinations" })).toHaveCount(1);
  const topClients = page.locator(".dashboard-rank-card").filter({ has: page.getByRole("heading", { name: "Top clients" }) });
  const topDestinations = page.locator(".dashboard-rank-card").filter({ has: page.getByRole("heading", { name: "Top destinations" }) });
  await expect(topClients.locator(".dashboard-rank-row").first()).toBeVisible();
  const clientLabels = await topClients.locator(".rank-title strong").allTextContents();
  const clientTotals = await topClients.locator(".rank-meter > strong").allTextContents();
  expect(clientLabels.map((value) => value.trim())).not.toContain("A/Home Reality");
  expect(clientLabels.map((value) => value.trim())).not.toContain("B/XHTTP relay");
  expect(clientLabels.map((value) => value.trim().toLowerCase())).not.toContain("dns-interest");
  expect(clientTotals.map((value) => value.trim())).not.toContain("0 B");
  await expect(topDestinations.locator(".dashboard-rank-row").first()).toBeVisible();
  await expect(topDestinations).not.toContainText(/No destination traffic observed|No concrete/i);
  await expect(topDestinations).not.toContainText(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  await expect(topDestinations).not.toContainText("Home Reality ingress");
});

test("home separates ranked bytes from profile connections before selecting a device", async ({ page, isMobile }, testInfo) => {
  const path = isMobile ? "/m" : "/";
  for (const period of isMobile ? ["today"] : ["today", "week", "month"]) {
    await page.goto(path + "?period=" + period);
    const region = page.getByRole("region", { name: "Where traffic goes" });
    await expect(region).toBeVisible();
    const video = region.getByRole("region", { name: "Possible P2P video" });
    await expect(video).toBeVisible();
    await expect(video).toContainText("Low confidence");
    await expect(video).toContainText("120 B");
    await expect(video).toContainText("12%");
    await expect(video).toContainText("Download 50 B");
    await expect(video).toContainText("Upload 70 B");
    await expect(video).toContainText("Last 45 min");
    await expect(video.getByRole("link")).toHaveAttribute("href", isMobile ? "/m/traffic" : "/traffic");
    expect(await video.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect(region.locator(".leaders-grid")).toHaveCSS("display", "grid");
    const payload = await (await page.request.get("/api/dashboard?period=" + period)).json();
    const analytics = payload.dashboard_analytics;
    for (const [title, rows, key] of [
      ["Top apps", analytics.topAppFamilies, "app_family"],
      ["By destination", analytics.topDestinations, "label"],
    ] as const) {
      const box = region.locator(".leaders-grid > div").filter({ hasText: title });
      await expect(box.locator("li")).toHaveCount(Math.min(3, rows.length));
      for (const [i, row] of rows.slice(0, 3).entries()) {
        const item = box.locator("li").nth(i);
        await expect(item.locator(".leader-name")).toHaveText(row[key]);
        await expect(item).toHaveAttribute("data-value", String(row.bytes));
        await expect(item.locator("b")).toHaveText(/B$/);
      }
    }
    const counts = region.locator(".leaders-grid > div").filter({ hasText: "Profile connections" });
    await expect(counts.locator("li")).toHaveCount(1);
    await expect(counts).toContainText("Google Meet");
    await expect(counts.locator("b")).toHaveText("1,255");
    await expect(counts).not.toContainText(/MB|GB|YouTube/);
    expect(await region.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect(region.getByRole("link", { name: "By client" })).toHaveAttribute("href", "#explore");
    if (period === "today") {
      await expect(region.locator(".leader-name a").first()).toHaveAttribute("href",
        (isMobile ? "/m" : "") + "/traffic?search=" + encodeURIComponent(analytics.topDestinations[0].label));
      await region.screenshot({path: testInfo.outputPath("leaders.png")});
    }
  }
});

test("dashboard renders prepared destination and app rankings without losing measured detail", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/?desktop=1" : "/");
  const response = await page.request.get("/api/dashboard?period=today&trafficClass=all");
  expect(response.ok()).toBeTruthy();
  const payload = await response.json();
  const analytics = payload.dashboard_analytics;
  expect(analytics.topDestinations.length).toBeGreaterThan(0);
  expect(analytics.topAppFamilies.length).toBeGreaterThan(0);
  for (const [heading, rows, key, limit] of [
    ["Top destinations", analytics.topDestinations, "label", 10],
    ["Top app families", analytics.topAppFamilies, "app_family", 5],
  ] as const) {
    const card = page.locator(".dashboard-rank-card").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
    await expect(card.locator(".dashboard-rank-row")).toHaveCount(Math.min(rows.length, limit));
    for (const row of rows.slice(0, limit)) await expect(card.getByText(row[key], { exact: true }).first()).toBeVisible();
    await expect(card).not.toContainText(/No attributed|No .*traffic observed/);
    await expect(card).not.toContainText(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    await card.screenshot({ path: test.info().outputPath(`prepared-${key}.png`) });
  }
  expect(analytics.topAppFamilies.reduce((sum: number, row: {bytes: number}) => sum + row.bytes, 0))
    .toBeLessThanOrEqual(analytics.trafficReconciliation.destinationEvidenceBytes);
});

test("apps selected device keeps byte traffic separate from DNS evidence", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/apps?client=test-iphone-heavy&desktop=1" : "/apps?client=test-iphone-heavy");
  const selectedApps = page.locator("section").filter({ has: page.getByRole("heading", { name: "App families for Test/iPhone Heavy" }) });
  await expect(selectedApps).toBeVisible();
  await expect(selectedApps).toContainText(/\bGB\b/);
  await expect(selectedApps).not.toContainText("86.3 KB");
  const latestDns = page.locator("section").filter({ has: page.getByRole("heading", { name: "Latest DNS domains for Test/iPhone Heavy" }) });
  await expect(latestDns).toBeVisible();
  await expect(latestDns.getByText("ip-only-dns.example.invalid")).toBeVisible();
  await expect(latestDns.getByText(/gs-loc.*apple/i)).toBeVisible();
});

test("mobile apps uses the same selected-client attribution as desktop", async ({ page, isMobile }) => {
  test.skip(!isMobile, "mobile-only compact Apps surface");
  await page.goto("/m/apps?client=test-iphone-heavy");
  const selectedApps = page.locator("section").filter({ has: page.getByRole("heading", { name: "App families" }) });
  await expect(selectedApps).toBeVisible();
  await expect(selectedApps).toContainText(/(?:MB|GB)/);
  await expect(selectedApps).not.toContainText("No app-family rows");
  const latestDns = page.locator("section").filter({ has: page.getByRole("heading", { name: "Latest DNS domains" }) });
  // This DNS-only fixture has no transferred bytes; the similarly named
  // youtube.test.invalid byte fixture must not substitute for DNS evidence.
  await expect(latestDns).toContainText("ip-only-dns.example.invalid");
  await expect(latestDns).toContainText("40 queries");
  await expect(latestDns).toContainText("youtubei.googleapis.com");
  await expect(latestDns).not.toContainText("youtube.test.invalid");
  await expect(latestDns).toContainText("Test/iPhone Heavy");
});

test("apps selected-device byte totals stay aligned for all visible app devices", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/apps?desktop=1" : "/apps");
  const deviceRows = page.locator("section").first().locator("tbody tr");
  const count = Math.min(await deviceRows.count(), 8);
  expect(count).toBeGreaterThan(0);

  for (let index = 0; index < count; index += 1) {
    const row = deviceRows.nth(index);
    const href = await row.locator("a[href^='/apps?']").first().getAttribute("href");
    const deviceBytes = parseByteText(await row.locator("td").nth(2).innerText());
    if (!href || deviceBytes < 1024 * 1024) continue;
    await page.goto(isMobile ? `${href}&desktop=1` : href);
    const summary = await page.locator("section").nth(1).locator(".toolbar .subtle").last().innerText();
    const appBytes = parseByteText(summary);
    expect(appBytes, `${href} app bytes should cover selected device bytes`).toBeGreaterThanOrEqual(deviceBytes * 0.95);
    if (appBytes > deviceBytes * 1.08) {
      await expect(page.getByRole("status").filter({ hasText: "Evidence exceeds measured window traffic" })).toBeVisible();
    } else {
      expect(appBytes).toBeLessThanOrEqual(deviceBytes * 1.08);
    }
  }
});

test("apps includes large unattributed clients and shows residual app traffic", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only Apps inventory coverage");
  await page.goto("/apps");
  const deviceList = page.locator("section").first();
  await expect(deviceList).toContainText("mobile-source-99");
  await expect(deviceList.locator("tbody tr").filter({ hasText: "1.5 MB" }).filter({ hasText: "Needs attribution" })).toHaveCount(1);
  await expect(deviceList).not.toContainText("683.6 KB");

  await page.goto("/apps?client=mobile-source-99");
  const selectedApps = page.locator("section").filter({ has: page.getByRole("heading", { name: "App families for mobile-source-99" }) });
  await expect(selectedApps).toBeVisible();
  await expect(selectedApps).toContainText("Other / uncategorized");
  await expect(selectedApps).toContainText("0 queries");
  await expect(selectedApps).toContainText("aggregate residual");
  const summary = await selectedApps.locator(".toolbar .subtle").last().innerText();
  expect(parseByteText(summary)).toBeGreaterThanOrEqual(2_300_000);
});

test("client sites do not manufacture byte-attributed domains from DNS interest", async ({ page, isMobile }) => {
  await page.goto((isMobile ? "/m/clients" : "/clients") + "?client=test-iphone-heavy&usageView=domains");
  const popular = page.getByRole("region", { name: "Client usage" });
  await expect(popular).toBeVisible();
  await expect(popular.getByRole("heading", { level: 2 })).toContainText("Test/iPhone Heavy");
  const rows = popular.getByRole("listitem");
  await expect(rows.first()).toBeVisible();
  await expect(popular).not.toContainText("ip-only-dns.example.invalid");
  await expect(popular).not.toContainText("youtubei.googleapis.com");
  await expect(popular).not.toContainText("dns_inferred");
  const labels = await rows.locator("strong").evaluateAll((nodes) => nodes.map((node) => node.textContent || ""));
  const domainLabels = labels.filter((value) => /\b[a-z0-9-]+\.[a-z]{2,}\b/i.test(value));
  expect(domainLabels.length).toBeLessThan(10);
});

test("mobile client detail keeps the inventory counter and traffic class", async ({ page, isMobile }) => {
  test.skip(!isMobile, "mobile client selection");
  await page.goto("/m/clients?trafficClass=client&period=week");
  const link = page.locator("a.mobile-row").first();
  const amount = await link.locator("b").first().innerText();
  await link.click();
  const usage = page.getByRole("region", { name: "Client usage" });
  await expect(usage.getByRole("group", { name: "Traffic measurements" }).locator("strong").first()).toHaveText(amount);
  expect(new URL(page.url()).searchParams.get("trafficClass")).toBe("client");
  expect(new URL(page.url()).searchParams.get("period")).toBe("week");
});

test("client usage follows the selected device and drills into the same app bytes", async ({ page, isMobile }) => {
  await page.goto((isMobile ? "/m/clients" : "/clients") + "?period=week&search=Heavy");
  const clientLink = page.locator('a[href*="client=test-iphone-heavy"]').first();
  if (isMobile) await expect(clientLink).toContainText("Apps & domains");
  await clientLink.click();
  const usage = page.getByRole("region", { name: "Client usage" });
  await expect(usage.getByRole("heading", { level: 2 })).toContainText("Test/iPhone Heavy");
  await expect(usage).toContainText("Week");
  const summary = usage.getByRole("group", { name: "Traffic measurements" });
  await expect(summary).toContainText("Device counter");
  await expect(summary).toContainText("Sampled flows");
  await expect(summary).toContainText("Without a domain");
  await expect(usage.getByRole("status")).toContainText("Samples exceed the device counter");
  const totals = await summary.innerText();
  const telegram = usage.getByRole("listitem").filter({ hasText: "Telegram" });
  await expect(telegram.locator("time")).toHaveText(/Latest interval \d{2}\.\d{2} \d{2}:\d{2} MSK/);
  const volume = await telegram.locator("progress").getAttribute("value");
  expect(Number(volume)).toBeGreaterThan(0);
  await telegram.getByRole("link").click();
  await expect(usage.getByRole("listitem")).toHaveCount(1);
  await expect(usage.getByRole("listitem")).toContainText("fixture.telegram.org");
  await expect(usage.locator("progress")).toHaveAttribute("value", String(volume));
  await usage.getByRole("link", { name: /^Domains/ }).click();
  await usage.getByLabel("Find an app or domain").fill("instagram");
  await usage.getByLabel("Sort usage").selectOption("recent");
  await usage.getByRole("button", { name: "Filter" }).click();
  await expect(usage.getByRole("listitem")).toHaveCount(1);
  await expect(usage.getByRole("listitem")).toContainText("fixture.instagram.com");
  await expect(usage.getByLabel("Sort usage")).toHaveValue("recent");
  expect(await summary.innerText()).toBe(totals);
  expect(await usage.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const url = new URL(page.url());
  expect(url.searchParams.get("period")).toBe("week");
  expect(url.searchParams.get("search")).toBe("Heavy");
  expect(url.searchParams.get("client")).toBe("test-iphone-heavy");
  if (isMobile) {
    await page.goto("/m/clients?period=week&client=test-iphone-heavy&search=unmatched&route=Direct");
    await expect(usage.getByRole("heading", { level: 2 })).toContainText("Test/iPhone Heavy");
    await expect(usage).toContainText("Samples filtered by Direct");
    await expect(page.locator("#inventory .mobile-row")).toHaveCount(0);
  }
  await usage.getByRole("link", { name: "Close client usage" }).click();
  await expect(usage).toHaveCount(0);
});

test("profile activity uses recorded connections and isolates applications per client", async ({ page, isMobile }) => {
  const path = isMobile ? "/m/clients" : "/clients";
  await page.goto(path + "?client=fixture-profile-C");
  const card = page.getByRole("region", { name: "Client usage" });
  await expect(card).toContainText("Not measured");
  await expect(card).toContainText("Observed connections");
  await expect(card).toContainText("1,234 connections");
  await expect(card).not.toContainText("0 B");
  const fits = () => card.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
  expect(await fits()).toBe(true);
  await card.getByRole("link", { name: /Google Meet/ }).click();
  await expect(card).toContainText("meet.google.com");
  expect(await fits()).toBe(true);
  await expect(card).not.toContainText("separate.example.invalid");
  await expect(card).not.toContainText("192.0.2.");
  await page.goto(path + "?client=fixture-profile-anyT");
  await expect(card).toContainText("separate.example.invalid");
  await expect(card).not.toContainText("Google Meet");
  await expect(card).not.toContainText("meet.google.com");
});

test.describe("Channel app history", () => {
  const channels = ["A/Home Reality", "Channel B", "Channel C", "Channel anyT",
    "Channel Snell", "Channel Amn", "Channel D", "Channel M"];
  for (const [i, channel] of channels.entries()) {
    test(`${channel} isolates one client's app history and counter`, async ({ page, isMobile }) => {
      const base = isMobile ? "/m" : "";
      const key = "fixture-lane-" + i;
      const params = new URLSearchParams({ client: key, channel });
      await page.goto(base + "/apps?" + params);
      const selected = page.locator("a[aria-current=true][href*='client=" + key + "']").first();
      await expect(selected).toBeVisible();
      const card = page.locator("#client-usage");
      if (channel === "Channel D" || channel === "Channel M") {
        await expect(card).toHaveCount(0);
        await expect(page.getByText(isMobile ? "No app-family rows for this device." : "No app-family rows", { exact: true })).toBeVisible();
        await page.goto(base + "/apps?client=" + key);
        await expect(page.getByText("Other / uncategorized", { exact: false })).toBeVisible();
        await expect(page.getByText("YouTube", { exact: false })).toHaveCount(0);
        await page.goto(base + "/clients?" + params);
        await expect(card.locator(".usage-measurements strong").first()).toHaveText(new RegExp("^" + (i + 2) + "(?:\\.0)? MB$"));
        await expect(card).not.toContainText("YouTube");
        return;
      }
      const count = (i + 1) + (i ? " connections" : " connection");
      await expect(card).toContainText("Profile counter");
      await expect(card.locator(".usage-measurements strong").first()).toHaveText(new RegExp("^" + (i + 2) + "(?:\\.0)? MB$"));
      await expect(card.locator("li")).toHaveCount(1);
      await expect(card.locator("li")).toContainText(count);
      await expect(card.locator("li")).not.toContainText("MB");
      await card.getByRole("link", { name: /Google Meet/ }).click();
      await expect(card.getByText("meet.google.com")).toBeVisible();
      expect(new URL(page.url()).searchParams.get("channel")).toBe(channel);
      await page.goto(base + "/clients?" + params);
      await expect(card.locator("li")).toContainText("Google Meet");
      await expect(card.locator("li")).toContainText(count);
      await page.goto(base + "/?device=" + key);
      await expect(page.locator("#app-list .xp-row").first()).toContainText("Google Meet");
      await page.locator("#app-list .xp-row").first().click();
      await expect(page.locator("#domain-list")).toContainText("meet.google.com");
    });
  }
});

test("Apps opens verified channel activity, keeps drill-down in Apps and isolates profiles", async ({ page, isMobile }) => {
  const path = isMobile ? "/m/apps" : "/apps";
  await page.goto(path + "?client=fixture-profile-C");
  const card = page.getByRole("region", { name: "Client usage" });
  await expect(card).toContainText("Observed connections");
  await expect(card).toContainText("1,234 connections");
  await expect(card).toContainText("Not measured");
  await expect(page.getByText("Other / uncategorized", { exact: false })).toHaveCount(0);
  await card.getByRole("link", { name: /Google Meet/ }).click();
  await expect(card).toContainText("meet.google.com");
  expect(new URL(page.url()).pathname).toBe(path);
  await expect(card).not.toContainText("separate.example.invalid");
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.locator("a[href*='client=fixture-profile-anyT']").first().click();
  await expect(card).toContainText("separate.example.invalid");
  await expect(card).not.toContainText("Google Meet");
  await page.goto(path + "?client=fixture-profile-C&channel=Channel%20B");
  await expect(card).toContainText("No recorded connections match");
  await expect(card).not.toContainText("Google Meet");
});

test("retained Home Reality connection counts cannot manufacture app or site byte rankings", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only Home Reality attribution detail");
  await page.goto("/apps?client=test-home-reality-estimated");
  const selectedApps = page.locator("section").filter({ has: page.getByRole("heading", { name: "App families for Test/Home Reality Estimated" }) });
  await expect(selectedApps).toBeVisible();
  await expect(selectedApps).toContainText("Other / uncategorized");
  await expect(selectedApps).toContainText("residual bytes");
  await expect(selectedApps).not.toContainText(/YouTube|Telegram|Apple/);
  await expect(selectedApps).toContainText("0 queries");
  const latestDns = page.locator("section").filter({ has: page.getByRole("heading", { name: "Latest DNS domains for Test/Home Reality Estimated" }) });
  await expect(latestDns).toContainText("No DNS domains for this device");

  await page.goto("/clients?client=test-home-reality-estimated&usageView=domains");
  const popular = page.getByRole("region", { name: "Client usage" });
  await expect(popular).toBeVisible();
  await expect(popular.getByRole("heading")).toContainText("Test/Home Reality Estimated");
  await expect(popular).toContainText("No domains linked to measured traffic");
  await expect(popular).not.toContainText("youtubei.googleapis.com");
  await expect(popular).not.toContainText("api.telegram.org");
});

test("flow workbench exposes inline detail and gated evidence", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only flow detail workbench; mobile uses the compact /m surface");
  await page.goto("/traffic");
  if (await page.getByText("No traffic rows").isVisible().catch(() => false)) {
    await expect(page.getByText("No traffic rows")).toBeVisible();
    return;
  }
  await expect(page.locator(".traffic-workbench")).toBeVisible();
  await expect(page.locator(".flow-detail-panel")).toBeVisible();
  await expect(page.locator(".flow-detail-panel")).toContainText("Why this route?");
  await expect(page.locator(".flow-detail-panel")).toContainText("Destination evidence");
  await expect(page.locator(".flow-detail-panel")).toContainText("Site / Operator view");
  const secondRow = page.locator(".route-table-card tbody tr").nth(1);
  const secondHref = await secondRow.locator("a").first().getAttribute("href");
  const selectedFlow = secondHref ? new URL(secondHref, "http://localhost").searchParams.get("flow") : "";
  await secondRow.locator(".col-route a").click();
  await expect(page).toHaveURL(/flow=/);
  const encodedFlow = selectedFlow ? encodeURIComponent(selectedFlow).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
  if (encodedFlow) await expect(page).toHaveURL(new RegExp(`flow=${encodedFlow}`));
  await expect(page.locator(".route-table-card tbody tr.selected")).toHaveCount(1);
  await expect(page.locator(".route-table-card tbody tr.selected a").first()).toHaveAttribute("href", new RegExp(`flow=${encodedFlow}`));
  const rawEvidence = page.locator(".flow-detail-panel .evidence-details summary").first();
  await rawEvidence.scrollIntoViewIfNeeded();
  await rawEvidence.click();
  await expect(page.locator(".flow-detail-panel .codebox").first()).toBeVisible();
});

test("shared route detail resolves exact flow session ids", async ({ page }) => {
  await page.goto(`/traffic/${encodeURIComponent("test-seed:flow:0001")}`);
  await expect(page.getByText("Why this route?")).toBeVisible();
  await expect(page.getByText("Route for")).toBeVisible();
});

test("traffic explorer hides technical evidence noise by default", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/traffic?desktop=1" : "/traffic");
  if (await page.getByText("No traffic rows").isVisible().catch(() => false)) {
    await expect(page.getByText("No traffic rows")).toBeVisible();
    return;
  }
  await expect(page.getByRole("heading", { name: "Flow Explorer" }).first()).toBeVisible();
  await expect(page.getByText("Read-only analysis of prepared flows")).toBeVisible();
  await expect(page.getByText("flows by volume with policy, route and risk context")).toBeVisible();
  await expect(page.locator(".flow-events-table th.col-destination")).toHaveText("Site / group");
  await expect(page.locator(".flow-events-table thead")).not.toContainText("Port");
  await expect(page.locator(".flow-events-table tbody tr .col-destination .evidence-kind").first()).toBeVisible();
  await expect(page.locator(".traffic-stream-meta").nth(1)).toContainText("hidden system/no-byte evidence");
  const firstRow = page.locator(".route-table-card tbody tr").first();
  if (await firstRow.count()) {
    await expect(firstRow).toBeVisible();
    await expect(firstRow).not.toContainText("Unknown");
    await expect(firstRow).not.toContainText("0 B");
  } else {
    await expect(page.getByText("No traffic rows")).toBeVisible();
  }
  await page.goto(isMobile ? "/traffic?diagnostics=1&desktop=1" : "/traffic?diagnostics=1");
  if (await page.getByText("No traffic rows").isVisible().catch(() => false)) {
    await expect(page.getByText("No traffic rows")).toBeVisible();
  } else {
    await expect(page.getByText("Diagnostics mode: technical DNS and route events are visible.")).toBeVisible();
  }
});

test("traffic class controls include personal cloud on desktop and mobile", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/traffic" : "/traffic");
  await expect(page.getByRole("heading", { name: "Flow Explorer" }).first()).toBeVisible();
  await expect(page.locator("select[name='trafficClass']")).toBeVisible();
  await expect(page.locator("select[name='trafficClass']")).toContainText("Personal cloud");
});

test("traffic intelligence is read-only and honors traffic class filters", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/intelligence?desktop=1&trafficClass=service_background" : "/intelligence?trafficClass=service_background");
  await expect(page.getByRole("heading", { name: "Traffic Intelligence" })).toBeVisible();
  await expect(page.locator("select[name='trafficClass']")).toHaveValue("service_background");
  await expect(page.getByText("Dry-run only")).toBeVisible();
  await expect(page.getByText("Destination intelligence")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Runtime deploy");
});

test("settings exposes sanitized routing policy on desktop and mobile", async ({ page, request, isMobile }) => {
  await page.goto(isMobile ? "/m/settings" : "/settings");
  await expect(page.getByRole("heading", { name: "Routing policy" }).first()).toBeVisible();
  await expect(page.getByText("Test/Home Laptop").first()).toBeVisible();
  await expect(page.getByText("Test/Channel A Full").first()).toBeVisible();
  await expect(page.getByText("Test/Channel B").first()).toBeVisible();
  await expect(page.getByText("Test/Channel C").first()).toBeVisible();
  await expect(page.getByText("ip-0f0a4411").first()).toBeVisible();
  await expect(page.locator("body")).not.toContainText("192.0.2.44");
  await expect(page.locator("body")).not.toContainText("02:00:5e:10:00:44");
  if (isMobile) {
    await expect(page.locator(".mobile-nav a[href='/m/settings']")).toHaveCount(1);
  }

  const response = await request.get("/api/settings");
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.routing_policy.summary.home_full_vps).toBe(2);
  expect(body.routing_policy.summary.channel_a_full_vps).toBe(1);
  expect(body.routing_policy.summary.channel_b_profiles).toBe(1);
  expect(body.routing_policy.summary.channel_c_profiles).toBe(1);
  const serialized = JSON.stringify(body.routing_policy);
  expect(serialized).toContain("ip-0f0a4411");
  expect(serialized).not.toContain("192.0.2.44");
  expect(serialized).not.toContain("02:00:5e:10:00:44");
});

test("traffic pages expose channel context without hiding mobile rows", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/traffic" : "/traffic");
  await expect(page.getByRole("heading", { name: "Flow Explorer" }).first()).toBeVisible();
  if (isMobile) {
    await expect(page.locator(".mobile-list .mobile-row").first()).toBeVisible();
    await expect(page.locator(".flow-detail-panel")).toHaveCount(0);
  } else {
    await expect(page.locator(".flow-events-table thead")).toContainText("Channel");
    await expect(page.locator(".flow-events-table tbody tr").first()).toBeVisible();
  }
});

test("traffic classes and live cadence are explicit", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/?desktop=1" : "/");
  await page.locator(".fold > summary").filter({ hasText: "Connection details" }).click();
  await expect(page.getByRole("heading", { name: "Service/background traffic" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Needs attribution" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Client traffic snapshot rows" })).toBeVisible();
  const clientRowsY = await page.getByRole("heading", { name: "Client traffic snapshot rows" }).boundingBox();
  const serviceY = await page.getByRole("heading", { name: "Service/background traffic" }).boundingBox();
  expect(clientRowsY?.y || 0).toBeLessThan(serviceY?.y || Number.POSITIVE_INFINITY);
  await page.goto(isMobile ? "/traffic?trafficClass=unclassified&desktop=1" : "/traffic?trafficClass=unclassified");
  await expect(page.locator("select[name='trafficClass']")).toHaveValue("unclassified");
  await expect(page.getByText("No traffic rows", { exact: true })
    .or(page.getByText("Needs attribution flows by volume"))).toBeVisible();
  await page.goto(isMobile ? "/live?desktop=1" : "/live");
  await expect(page.getByText("Auto-refresh around 10 minutes")).toBeVisible();
  if (!isMobile) await expect(page.getByText("Service/background live events")).toBeVisible();
});

test("flow layout and row selection stay stable on desktop", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only flow layout smoke");
  await page.setViewportSize({ width: 2048, height: 900 });
  await page.goto("/traffic");
  if (await page.getByText("No traffic rows").isVisible().catch(() => false)) return;

  const meta = page.locator(".traffic-stream-meta").nth(1);
  const header = page.locator(".flow-events-table thead").first();
  await expect(meta).toBeVisible();
  await expect(header).toBeVisible();
  const metaBox = await meta.boundingBox();
  const headerBox = await header.boundingBox();
  expect((headerBox?.y || 0)).toBeGreaterThan((metaBox?.y || 0) + (metaBox?.height || 0) - 1);

  const kpiBox = await page.locator(".flow-kpi-wide").boundingBox();
  const labelBoxes = await page.locator(".flow-kpi-wide .flow-vps-breakdown small").evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    })
  );
  for (const box of labelBoxes) {
    expect(box.left).toBeGreaterThanOrEqual((kpiBox?.x || 0) - 1);
    expect(box.right).toBeLessThanOrEqual((kpiBox?.x || 0) + (kpiBox?.width || 0) + 1);
  }
});

test("Live background totals match the API even on an empty page", async ({ page, request, isMobile }) => {
  const query = "trafficClass=service_background&pageSize=10";
  const response = await request.get(`/api/live?${query}`);
  expect(response.ok()).toBeTruthy();
  const { pagination: { total }, events } = await response.json();
  expect(total).toBeGreaterThan(0);
  if (isMobile) {
    await page.goto(`/m/live?${query}`);
    await expect(page.getByText(`${total} events`, { exact: true })).toBeVisible();
    await page.goto(`/m/live?${query}&page=9999`);
    await expect(page.getByText(`${total} events`, { exact: true })).toBeVisible();
    return;
  }
  const card = page.locator(".service-events-card");
  await page.goto("/live?servicePageSize=10");
  await expect(card).toContainText(`showing ${events.length} of ${total}`);
  await expect(card.locator("tbody tr")).toHaveCount(events.length);
  await page.goto("/live?servicePageSize=10&servicePage=9999");
  await expect(card).toContainText(`showing 0 of ${total}`);
  await expect(card.locator("tbody tr")).toHaveCount(0);
});

test("live filters keep event pagination scoped", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/live?client=__no_such_client__&desktop=1" : "/live?client=__no_such_client__");
  await expect(page.getByRole("heading", { name: "Live event stream" })).toBeVisible();
  await expect(page.locator(".live-primary .dense-top-pager .pagination")).toContainText("Showing 0-0 of 0");
  await expect(page.locator(".live-primary-footer .pagination")).toContainText("Showing 0-0 of 0");
  if (!isMobile) await expect(page.locator(".service-events-card .pagination")).toContainText("Showing 0-0 of 0");
  await page.waitForTimeout(1200);
  await expect(page.locator(".live-primary .dense-top-pager .pagination")).toContainText("Showing 0-0 of 0");
  await expect(page.locator(".live-primary-footer .pagination")).toContainText("Showing 0-0 of 0");
});

test("console text stays readable without losing table density or mobile tap targets", async ({ page, isMobile }) => {
  if (isMobile) {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto("/m");
    await expect(page.locator(".mobile-row strong").first()).toHaveCSS("font-size", "16px");
    const links = page.locator(".mobile-dock a");
    await expect(links).toHaveCount(5);
    for (const link of await links.all()) {
      await expect(link).toBeVisible();
      expect(await link.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    return;
  }

  for (const path of ["/traffic", "/dns", "/clients", "/apps"]) {
    await page.goto(path);
    const table = page.locator(".explorer-scroll table").first();
    const row = table.locator("tbody tr").first();
    await expect(row).toBeVisible();
    await expect(table.locator("th").first()).toHaveCSS("font-size", "13px");
    await expect(row.locator("td").first()).toHaveCSS("font-size", "15px");
    if (path === "/traffic" || path === "/dns") {
      const detail = row.locator(".col-destination small, .dns-col-domain small");
      await expect(detail).toBeVisible();
      await expect(detail).toHaveCSS("font-size", "13px");
    }
    const height = await row.evaluate(el => el.getBoundingClientRect().height);
    expect(height, path).toBeGreaterThanOrEqual(48);
    expect(height, path).toBeLessThanOrEqual(52);
  }
});

test("dense console tables keep pagination controls visible", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only dense table smoke");
  await page.setViewportSize({ width: 2048, height: 760 });
  for (const path of ["/live", "/dns"]) {
    await page.goto(path);
    await expect(page.locator(".dense-top-pager .pagination").first()).toBeVisible();
    await expect(page.locator(".pagination").first()).toBeVisible();
  }

  await page.goto("/traffic");
  if (!(await page.getByText("No traffic rows").isVisible().catch(() => false))) {
    await expect(page.locator(".traffic-stream-card .dense-top-pager .pagination")).toBeVisible();
    await expect(page.locator(".traffic-stream-card .live-card-footer .pagination")).toBeVisible();
  }
});

test("clients separate inventory from selected-window traffic", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/clients?desktop=1" : "/clients");
  await expect(page.getByRole("heading", { name: "Device Inventory" })).toBeVisible();
  await expect(page.getByText("traffic for selected window")).toBeVisible();
  const headers = page.locator(".clients-table").first().locator("th");
  await expect(headers.nth(0)).toHaveText("Device");
  await expect(headers.nth(1)).toHaveText("Channel");
  await expect(headers.nth(2)).toHaveText("Window traffic");
  await expect(page.locator(".clients-table th").filter({ hasText: "Window traffic" }).first()).toBeAttached();
  await expect(page.locator(".clients-table-scroll").first()).toBeVisible();
});

test("clients row selection updates the detail panel", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only client detail panel");
  test.slow();
  await page.goto("/clients");
  const secondRow = page.locator(".clients-card tbody tr").nth(1);
  if ((await secondRow.count()) === 0) return;
  const deviceName = (await secondRow.locator("td").first().innerText()).trim();
  const secondHref = await secondRow.locator("a").first().getAttribute("href");
  const selectedClient = secondHref ? new URL(secondHref, "http://localhost").searchParams.get("client") : "";
  await secondRow.locator("td").nth(1).click();
  await expect(page).toHaveURL(/client=/);
  if (selectedClient) expect(new URL(page.url()).searchParams.get("client")).toBe(selectedClient);
  await expect(page.locator(".clients-card tbody tr.selected")).toHaveCount(1);
  await expect(page.locator(".side-panel")).toContainText(deviceName);
});

test("clients expose lane drilldown and route evidence", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only client lane panel");
  await page.goto("/clients?trafficClass=client");
  await expect(page.getByText("Select a device to inspect details", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Traffic lanes" })).toHaveCount(0);
  const firstClient = page.locator(".clients-card tbody tr").first();
  const inventoryBytes = await firstClient.getByRole("cell").nth(2).innerText();
  await firstClient.locator(".row-link").first().click();
  await expect(page.getByRole("heading", { name: "Traffic lanes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Destinations by lane" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Route evidence" })).toBeVisible();
  const panel = page.locator(".side-panel");
  await expect(panel).toContainText("Counter allocated");
  await expect(panel.locator(".detail-row").filter({ has: page.getByText("Window traffic", { exact: true }) }).locator("strong")).toHaveText(inventoryBytes);
  await expect(panel.locator(".detail-row").filter({ has: page.getByRole("link", { name: "All", exact: true }) }).locator("strong")).toHaveText(inventoryBytes);
  await page.getByRole("link", { name: /Service\/system/ }).first().click();
  await expect(page).toHaveURL(/lane=service_system/);
  expect(new URL(page.url()).searchParams.get("trafficClass")).toBe("client");
});

test("a traffic cell opens the selected inline detail with the existing page size", async ({ page, isMobile }) => {
  test.skip(isMobile, "the table is desktop only");
  await page.goto("/traffic?pageSize=25");
  const row = page.locator(".flow-events-table tbody tr:not(.selected)").first();
  const destination = row.locator(".col-destination a");
  const href = await destination.getAttribute("href");
  expect(href).toBeTruthy();
  expect(await row.locator(".col-client a").getAttribute("href")).toBe(href);
  const expected = new URL(href!, page.url());
  expect(expected.searchParams.get("pageSize")).toBe("25");
  expect(expected.searchParams.get("flow")).toBeTruthy();
  await destination.click();
  await expect(page).toHaveURL(expected.href);
  await expect(page.locator(".flow-events-table tr.selected .col-client a")).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".flow-detail-panel")).toBeVisible();
});

test("traffic and live primary destinations hide raw IP labels", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/traffic?desktop=1" : "/traffic");
  if (!(await page.getByText("No traffic rows").isVisible().catch(() => false))) {
    await expect(page.locator(".flow-events-table tbody tr .col-destination").first()).toBeVisible();
    const labels = await page.locator(".flow-events-table tbody tr .col-destination .destination-cell > span:first-child").allTextContents();
    expect(labels.join("\n")).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  }
  await page.goto(isMobile ? "/live?desktop=1" : "/live");
  const liveLabels = await page.locator(".client-activity-table tbody tr .live-col-destination").allTextContents();
  expect(liveLabels.join("\n")).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
});

test("live summary shows milliseconds and aggregated DNS interest", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop-only live summary panels");
  await page.goto("/live");
  const firstTime = page.locator(".client-activity-table tbody tr .live-col-time").first();
  if (await firstTime.count()) await expect(firstTime).toHaveText(/\d{2}:\d{2}:\d{2}\.\d{3}/);

  const dnsSection = page.locator(".grid.three section").filter({ has: page.getByRole("heading", { name: "DNS interest" }) });
  const domains = (await dnsSection.locator(".detail-row span").allTextContents()).map((value) => value.trim()).filter(Boolean);
  expect(new Set(domains).size).toBe(domains.length);
});

test("mobile keeps controls and content reachable", async ({ page, isMobile }) => {
  test.skip(!isMobile, "mobile-only overflow smoke");
  await page.goto("/m/clients");
  await expect(page.locator(".mobile-shell")).toBeVisible();
  await expect(page.locator("input[name='search']")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Clients" })).toBeVisible();
});

test("mobile first paint applies shell CSS", async ({ page, isMobile }, testInfo) => {
  test.skip(!isMobile, "mobile first-paint contract");
  await page.goto("/");
  await expect(page).toHaveURL(/\/m(?:\?|$)/);
  await expect(page.locator(".mobile-shell")).toBeVisible();
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 18, 20)");
  const styled = await page.locator(".mobile-shell").evaluate((element) => {
    const style = getComputedStyle(element);
    return style.boxSizing === "border-box" && parseFloat(style.paddingLeft) > 0;
  });
  expect(styled).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("mobile-first-paint.png"), fullPage: true });
});

test("mobile serves compact heavy console pages", async ({ page, isMobile }) => {
  test.skip(!isMobile, "mobile-only compact SSR smoke");

  await page.goto("/traffic");
  await expect(page).toHaveURL(/\/m\/traffic/);
  await expect(page.getByRole("heading", { name: "Flow Explorer" }).first()).toBeVisible();
  await expect(page.locator(".flow-detail-panel")).toHaveCount(0);
  expect(await page.locator(".mobile-list .mobile-row").count()).toBeLessThanOrEqual(25);

  await page.goto("/dns");
  await expect(page).toHaveURL(/\/m\/dns/);
  await expect(page.getByRole("heading", { name: "DNS Query Log" })).toBeVisible();
  await expect(page.locator(".dns-insights")).toHaveCount(0);
  expect(await page.locator(".mobile-list .mobile-row").count()).toBeLessThanOrEqual(25);

  await page.goto("/clients");
  await expect(page).toHaveURL(/\/m\/clients/);
  await expect(page.getByRole("heading", { name: "Clients" })).toBeVisible();
  await expect(page.locator(".clients-layout > .side-panel")).toHaveCount(0);
  await expect(page.locator(".mobile-list .mobile-row").first()).toBeVisible();

  await page.goto("/live");
  await expect(page).toHaveURL(/\/m\/live/);
  await expect(page.getByRole("heading", { name: "Live event stream" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Client activity summary" })).toBeVisible();
  await expect(page.locator(".service-events-card")).toHaveCount(0);
  await expect(page.locator(".live-secondary-grid")).toHaveCount(0);

  await page.goto("/health");
  await expect(page).toHaveURL(/\/m\/health/);
  await expect(page.getByRole("heading", { level: 1, name: "Health Center" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Health Center" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Alarm Center" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Deploy Gate" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Leak-check evidence" })).toBeVisible();
  await expect(page.locator(".cards .card").first()).toBeVisible();
  await expect(page.locator(".health-layout > .side-panel")).toHaveCount(0);
  await expect(page.locator("script[src*='/_next/']")).toHaveCount(0);

  await page.goto("/catalog");
  await expect(page).toHaveURL(/\/m\/catalog/);
  await expect(page.getByRole("heading", { name: "Catalog" })).toBeVisible();
  await expect(page.locator(".side-panel")).toHaveCount(0);
  await expect(page.getByText("Desktop version").first()).toBeVisible();
});

test("mobile health is raw HTML without Next hydration scripts", async ({ request }) => {
  const response = await request.get("/m/health");
  expect(response.ok()).toBeTruthy();
  const body = await response.text();
  expect(response.headers()["content-type"]).toContain("text/html");
  expect(body).toContain("Health Center");
  expect(body).toContain("Alarm Center");
  expect(body).not.toContain("/_next/static/chunks");
  expect(body).not.toContain("self.__next_f");
});

test("mobile redirect preserves bypass and safe routes", async ({ page, request, isMobile }) => {
  test.skip(!isMobile, "mobile-only redirect smoke");
  test.slow();

  await page.goto("/traffic");
  await expect(page).toHaveURL(/\/m\/traffic/);

  const forwardedRedirect = await request.get("/traffic", {
    headers: {
      host: "127.0.0.1:3000",
      "sec-ch-ua-mobile": "?1",
      "user-agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      "x-forwarded-host": "console.example.invalid:2087",
      "x-forwarded-port": "2087",
      "x-forwarded-proto": "https",
    },
    maxRedirects: 0,
  });
  expect(forwardedRedirect.status()).toBe(307);
  expect(forwardedRedirect.headers().location).toBe("https://console.example.invalid:2087/m/traffic");

  const forwardedAliasRedirect = await request.get("/traffic", {
    headers: {
      host: "127.0.0.1:3000",
      "sec-ch-ua-mobile": "?1",
      "user-agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      "x-forwarded-host": "console.example.invalid",
      "x-forwarded-port": "2087",
      "x-forwarded-proto": "https",
    },
    maxRedirects: 0,
  });
  expect(forwardedAliasRedirect.status()).toBe(307);
  expect(forwardedAliasRedirect.headers().location).toBe("https://console.example.invalid/m/traffic");

  await page.goto("/traffic?desktop=1");
  await expect(page).toHaveURL(/\/traffic\?desktop=1/);
  await expect(page.locator(".mobile-shell")).toHaveCount(0);

  const flowDetail = await request.get(`/traffic/${encodeURIComponent("test-seed:flow:0001")}`, {
    headers: {
      "sec-ch-ua-mobile": "?1",
      "user-agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    },
  });
  expect(flowDetail.url()).toContain("/traffic/test-seed%3Aflow%3A0001");

  await page.goto("/api/health");
  await expect(page).toHaveURL(/\/api\/health/);
  await expect(page.locator("body")).toContainText("ok");

  await page.goto("/m/live");
  await expect(page).toHaveURL(/\/m\/live/);

  await page.goto("/health");
  await expect(page).toHaveURL(/\/m\/health/);
});

test("api smoke endpoints respond", async ({ request }) => {
  for (const path of ["/api/dashboard", "/api/flows", "/api/dns", "/api/alarms", "/api/clients", "/api/health", "/api/catalog", "/api/live", "/api/budget", "/api/settings", "/api/reports/llm-safe?format=json", "/api/notifications", "/api/notifications/settings", "/api/audit"]) {
    const response = await request.get(path);
    expect(response.ok(), path).toBeTruthy();
    const body = await response.json();
    expect(body).toBeTruthy();
  }
});

test("alarm state actions are exposed when alarms exist", async ({ request }) => {
  const response = await request.get("/api/alarms?pageSize=1");
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  if (!body.alarms?.length) return;
  const id = encodeURIComponent(body.alarms[0].id);
  for (const path of [`/api/alarms/${id}/ack`, `/api/alarms/${id}/snooze`, `/api/alarms/${id}/open`]) {
    const action = await request.post(path, { data: { minutes: 60 } });
    expect(action.ok(), path).toBeTruthy();
    const actionBody = await action.json();
    expect(actionBody).toHaveProperty("ok");
  }
});

test("controlled actions require confirmation and write auditable responses", async ({ request }) => {
  const review = await request.post("/api/actions/catalog/review", {
    data: { domain: "example.invalid", decision: "approve", reason: "playwright smoke" },
  });
  expect(review.ok()).toBeTruthy();
  const dryRun = await request.post("/api/actions/catalog/dry-run");
  expect(dryRun.ok()).toBeTruthy();
  const apply = await request.post("/api/actions/catalog/apply", { data: { confirmation: "wrong" } });
  expect(apply.ok()).toBeTruthy();
  const applyBody = await apply.json();
  expect(applyBody.status).toBe("confirmation_required");
  const settings = await request.post("/api/notifications/settings", { data: { stale_minutes: 30 } });
  expect(settings.ok()).toBeTruthy();
});

test("new channel inventory stays distinct on desktop and mobile", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/settings" : "/settings");
  for (const channel of ["D", "anyT", "Snell"]) {
    await expect(page.getByText(`Test/Channel ${channel}`, { exact: true })).toBeVisible();
  }
  await expect(page.getByText(/experimental/).first()).toBeVisible();
  await expect(page.getByText(/inventory only/i).first()).toBeVisible();
});

test("channel health distinguishes runtime evidence from application acceptance", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/health" : "/health");
  await expect(page.getByRole("heading", { name: "Channel health", exact: true })).toBeVisible();
  for (const [channel, status] of [["D", "DISABLED"], ["anyT", "OK"], ["Snell", "WARN"], ["Amn", "DISABLED"]]) {
    const card = page.locator(`[data-channel="${channel}"]`);
    await expect(card).toContainText(status);
    await expect(card).toContainText("Application probe not observed");
    await expect(card).toContainText("Traffic coverage depends on the channel collector");
  }
});

test("channel overview exposes traffic, clients, history and honest health", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/channels" : "/channels");
  await expect(page.getByRole("heading", { name: "Channels", exact: true })).toBeVisible();
  await expect(page.getByText("Runtime status is not an authenticated application test.", { exact: false })).toBeVisible();
  const tabs = page.getByRole('navigation', { name: 'Channel views' });
  await tabs.getByRole('link', { name: 'Clients', exact: true }).click();
  await expect(page.getByRole("heading", { name: "Clients by channel" })).toBeVisible();
  await tabs.getByRole('link', { name: 'Apps', exact: true }).click();
  await expect(page.getByRole("heading", { name: "Observed apps by channel" })).toBeVisible();
  await tabs.getByRole('link', { name: 'History', exact: true }).click();
  await expect(page.getByRole("heading", { name: "Daily channel history" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Channels", exact: true })).toBeVisible();
});

test("channel overview preserves selected channel in URL and filters client rows", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/channels?view=clients" : "/channels?view=clients");
  const channel = page.locator('select[name="channel"]');
  const value = await channel.locator('option').nth(1).getAttribute('value');
  expect(value).toBeTruthy();
  await channel.selectOption(value!);
  await page.locator('select[name="period"]').selectOption('last7');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page).toHaveURL(/channel=/);
  await expect(page).toHaveURL(/period=last7/);
  await expect(channel).toHaveValue(value!);
  const section = page.locator('section').filter({has: page.getByRole('heading', {name:'Clients by channel'})});
  for (const cell of await section.locator('tbody tr td:first-child').allTextContents()) expect(cell).toBe(value);
});

test("live API uses the same flow list as the flows API", async ({ request }) => {
  const [live, flows] = await Promise.all([request.get('/api/live?pageSize=5'), request.get('/api/flows?pageSize=8')]);
  expect(live.ok()).toBeTruthy();
  expect(flows.ok()).toBeTruthy();
  const liveBody = await live.json();
  const flowsBody = await flows.json();
  expect(liveBody.flows.map((row: { id: string }) => row.id)).toEqual(flowsBody.flows.map((row: { id: string }) => row.id));
});

test("dashboard shares include unnamed traffic and preserve the scope in Apps", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop ranking percentages");
  await page.goto("/");
  for (const title of ["Top app families", "Top destinations"]) {
    const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    const detail = Number(await panel.locator(".rank-coverage").getAttribute("data-detail-bytes"));
    expect(detail).toBeGreaterThan(0);
    const shares = panel.locator(".rank-meter > span");
    await expect(shares.first()).toBeVisible();
    for (const share of await shares.all()) {
      const pct = 100 * Number(await share.getAttribute("data-bytes")) / detail;
      expect(pct).toBeGreaterThan(0);
      await expect(share).toHaveText(pct < 0.1 ? "<0.1%" : pct.toFixed(1) + "%");
    }
  }
  await page.goto("/?period=week&trafficClass=client");
  await expect(page.getByRole("link", { name: "Open Apps", exact: true })).toHaveAttribute("href", "/apps?period=week&trafficClass=client");
});

test("Apps separates named and unassigned traffic on the selected device", async ({ page, isMobile }) => {
  await page.goto((isMobile ? "/m/apps" : "/apps") + "?client=mobile-source-99");
  const coverage = page.locator(".app-coverage");
  await expect(coverage).toContainText("Named apps");
  await expect(coverage).toContainText("Unassigned");
  const meter = coverage.getByRole("progressbar");
  await expect(meter).toBeVisible();
  expect(Number(await meter.getAttribute("value"))).toBeLessThan(Number(await meter.getAttribute("max")));
});

test("dashboard client traffic status is not presented as a health check", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop dashboard");
  await page.goto("/");
  const clients = page.locator(".dashboard-rank-card").filter({ has: page.getByRole("heading", { name: "Top clients" }) });
  await expect(clients.locator(".rank-status").first()).toHaveText("Observed");
  await expect(clients.locator(".rank-status").first()).toHaveAttribute("title", /not channel health|see Channels/i);
});

test("mobile channel components keep styled controls and separated traffic values", async ({ page }) => {
  await page.goto('/m');
  await expect(page.locator('.mobile-kpis')).toContainText('Client traffic');
  await expect(page.locator('.mobile-kpis')).toContainText('Channels');
  const row = page.locator('.mobile-card .detail-row').first();
  // Next can stream this row inside a hidden container before revealing it.
  await expect(row).toBeVisible();
  await expect(row).toHaveCSS('display', 'grid');
  expect(await row.evaluate(element => {
    const label=element.querySelector('span')!.getBoundingClientRect();
    const value=element.querySelector('strong')!.getBoundingClientRect();
    return label.right < value.left;
  })).toBe(true);
  await expect(page.getByRole('link',{name:'30-day history'})).toBeVisible();
  await page.goto('/m/channels');
  await expect(page.locator('.channel-filters')).toHaveCSS('display','grid');
  await expect(page.locator('.channel-filters select').first()).toHaveCSS('background-color','rgb(34, 38, 43)');
  await expect(page.locator('.channel-health-grid')).toHaveCSS('display','grid');
  await expect(page.locator('.intelligence-tabs')).toHaveCSS('display','flex');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.goto('/m/channels?period=last30&view=history');
  await expect(page.locator('.channel-history-row').first()).toHaveCSS('display','grid');
});

test("overview keeps period, filters and chart details accessible", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop dashboard");
  await page.goto("/");
  await expect(page.locator(".sidebar a.nav")).toHaveCount(13);
  await expect(page.getByRole("heading", { name: "Route split" })).toBeVisible();
  const point = page.locator(".traffic-sample").last();
  await point.focus();
  await expect(point.locator(".traffic-readout")).toBeVisible();
  await page.locator(".overview-filters summary").click();
  await page.locator(".page-filters select[name='trafficClass']").selectOption("client");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("navigation", { name: "Traffic period" }).getByText("Week").click();
  await expect(page).toHaveURL(/period=week/);
  await expect(page.locator(".page-filters select[name='trafficClass']")).toHaveValue("client");
  await page.locator(".snapshot-info summary").click();
  await expect(page.locator(".source-strip")).toContainText("Traffic");
  await page.locator(".alerts-link").click();
  await expect(page.locator("#alarms")).toBeInViewport();
  await page.setViewportSize({ width: 1024, height: 720 });
  await expect(page.locator(".sidebar").getByRole("link", { name: "Clients" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("mobile navigation works with native links and a single search field", async ({ page, isMobile }) => {
  test.skip(!isMobile, "compact mobile navigation");
  await page.goto("/");
  const dock = page.getByRole("navigation", { name: "Mobile Console navigation" });
  await expect(dock.getByRole("link")).toHaveText(["Home", "Flows", "Clients", "Channels", "Health"]);
  await dock.getByRole("link", { name: "Flows" }).click();
  await expect(page).toHaveURL(/\/m\/traffic(?:[?#]|$)/);
  await expect(page.locator("input[name=search]")).toHaveCount(1);
  // The streamed document can already contain the form in a hidden segment.
  const route = page.locator("select[name=route]");
  await expect(route).toBeVisible();
  expect(await route.evaluate(field => field.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await page.locator(".mobile-more summary").click();
  await page.locator(".mobile-more").getByText("Live", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Client activity summary" })).toBeVisible();
  await dock.getByRole("link", { name: "Health" }).click();
  await expect(page.getByRole("heading", { name: "Alarm Center" })).toBeVisible();
  await expect(page.locator("script[src*='_next']")).toHaveCount(0);
  await page.getByRole("link", { name: "Clients", exact: true }).click();
  await expect(page).toHaveURL(/\/m\/clients/);
});

test("empty flow searches preserve selected filters until reset, including desktop mode", async ({ page, isMobile }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/traffic?desktop=1");
  const form = page.getByRole("form", { name: "Filters" });
  await form.locator("[name=route]").selectOption("VPS");
  const channel = form.locator("[name=channel]");
  const chosen = (await channel.selectOption({ index: 1 }))[0];
  await form.getByRole("textbox").fill("no-such-destination.invalid");
  await expect(form.locator("[name=route]")).toHaveValue("VPS");
  await form.getByRole("button").click();
  await expect(page.getByText("No traffic rows", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("route")).toBe("VPS");
  expect(new URL(page.url()).pathname).toBe("/traffic");
  if (isMobile) expect(new URL(page.url()).searchParams.get("desktop")).toBe("1");
  await expect(channel).toHaveValue(chosen);
  await expect(form.locator("[name=route]")).toHaveValue("VPS");
  await page.getByText("Reset filters", { exact: true }).click();
  await expect(page.locator(".flow-events-table tbody tr").first()).toBeVisible();
  await expect(channel).toHaveValue("all");
  await expect(form.locator("[name=route]")).toHaveValue("all");
  await expect(form.getByRole("textbox")).toHaveValue("");
  expect(errors).toEqual([]);
});

test("desktop filters follow the available data on each screen", async ({ page }) => {
  await page.goto("/dns?desktop=1");
  const form = page.getByRole("form", { name: "Filters" });
  await expect(form.locator("[name=period]")).toBeDisabled();
  await expect(form.locator("[name=trafficClass]")).toHaveCount(0);
  await form.locator("[name=route]").selectOption("Direct");
  await form.getByRole("button").click();
  await expect(page).toHaveURL(/route=Direct/);
  await expect(form.locator("[name=route]")).toHaveValue("Direct");
  await page.goto("/catalog?desktop=1");
  await form.getByRole("textbox").fill("absent-from-fixture.invalid");
  await form.getByRole("button").click();
  await expect(page.getByText("No matching catalog entries")).toBeVisible();
  await page.goto("/settings?desktop=1");
  await expect(form).toHaveCount(0);
  await page.goto("/?desktop=1");
  await page.locator(".fold > summary").filter({ hasText: "Connection details" }).click();
  const row = page.locator("section").filter({ has: page.getByText("Client traffic snapshot rows", { exact: true }) }).locator("tbody a").first();
  const destination = await row.innerText();
  const href = new URL((await row.getAttribute("href"))!, page.url());
  expect(href.searchParams.get("search")).toBe(destination);
  expect(href.searchParams.has("flow")).toBe(false);
});

test("Apps does not replace an unknown selection with another device", async ({ page, isMobile }) => {
  const base = isMobile ? "/m/apps" : "/apps";
  await page.goto(base + "?client=absent-from-fixture");
  await expect(page.getByText(/^No app-family rows/).first()).toBeVisible();
  await expect(page.locator("a[href*='apps?'][aria-current=true]")).toHaveCount(0);
  await page.goto(base + "?search=absent-from-fixture");
  await expect(page.getByText(/^No app-family rows/).first()).toBeVisible();
});

test("Apps keeps the clicked inventory ID when two clients share an observed alias", async ({ page, isMobile }) => {
  await page.goto(isMobile ? "/m/apps" : "/apps");
  const link = page.locator("a[href*='apps?'][href*='client=192.0.2.90']").first();
  await link.click();
  const active = page.locator("a[href*='apps?'][aria-current=true]");
  await expect(active).toHaveCount(1);
  await expect(active).toHaveAttribute("href", /client=192\.0\.2\.90/);
});

test.describe("Dashboard client activity", () => {
  test.use({ javaScriptEnabled: false, baseURL: "http://127.0.0.1:3218" });

  test("client activity keeps measurements and profile connections isolated", async ({ page, isMobile }) => {
    await page.goto("/");
    const path = isMobile ? "/m" : "/";
    expect(new URL(page.url()).pathname).toBe(path);
    const panel = page.getByRole("region", { name: "Client activity" });
    await expect(panel.getByRole("combobox")).toHaveValue("test-iphone-heavy");
    await expect(panel.locator(".xp-grid")).toHaveCSS("display", "grid");
    await expect(panel).not.toContainText("ip-only-dns.example.invalid");
    await expect(panel.locator("progress")).toHaveCount(2);
    const app = panel.locator("#app-list .xp-row").filter({ hasText: "Telegram" });
    const volume = await app.locator("b").innerText();
    await app.click();
    const domains = panel.locator("#domain-list .xp-row");
    await expect(domains).toHaveCount(1);
    await expect(domains).toContainText("fixture.telegram.org");
    await expect(domains.locator("b")).toHaveText(volume);
    await panel.getByRole("link", { name: "Latest", exact: true }).click();
    await expect(domains).toHaveCount(1);
    await expect(panel.getByRole("combobox")).toHaveValue("test-iphone-heavy");
    for (const profile of ["C", "anyT"]) {
      await panel.getByRole("combobox").selectOption("fixture-profile-" + profile);
      await panel.getByRole("button", { name: "Show" }).click();
      await expect(panel).toContainText("recorded connections");
      await expect(panel).not.toContainText("fixture.telegram.org");
      await expect(panel).toContainText(profile === "C" ? "meet.google.com" : "separate.example.invalid");
      await expect(panel).not.toContainText(profile === "C" ? "separate.example.invalid" : "meet.google.com");
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await domains.first().click();
    await expect(page.locator("#client-usage")).toContainText("separate.example.invalid");
    await page.goto(path + "?device=not-a-client");
    await expect(page.locator("#explore")).toContainText("No matching client");
    await expect(page.locator('a[href^="/preview"], a[href^="/m/preview"]')).toHaveCount(0);
  });

  test("old dashboard links keep the chosen client and respect desktop mode", async ({ page, isMobile }) => {
    await page.goto("/preview?device=fixture-profile-C");
    expect(new URL(page.url()).pathname).toBe(isMobile ? "/m" : "/");
    await expect(page.locator("#explore select")).toHaveValue("fixture-profile-C");
    await page.goto("/m/preview?device=fixture-profile-anyT");
    expect(new URL(page.url()).pathname).toBe("/m");
    await expect(page.locator("#explore select")).toHaveValue("fixture-profile-anyT");
    await page.goto("/preview?desktop=1&device=test-iphone-heavy");
    expect(new URL(page.url()).pathname).toBe("/");
    await page.locator("#explore select").selectOption("fixture-profile-C");
    await page.locator("#explore button").click();
    expect(new URL(page.url()).pathname).toBe("/");
    expect(new URL(page.url()).searchParams.get("desktop")).toBe("1");
    await expect(page.locator("#explore")).toContainText("recorded connections");
  });
});
