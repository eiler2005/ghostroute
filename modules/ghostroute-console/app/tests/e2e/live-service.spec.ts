import { expect, test } from "@playwright/test";

const serviceRequest = (url: URL) => url.pathname === "/api/live" && url.searchParams.get("view") === "service";

test("service view projects the exact filtered Live events and pagination", async ({ request, isMobile }) => {
  test.skip(isMobile, "the desktop service section uses this view");
  const search = "ocsp.apple.com";
  const sampleResponse = await request.get("/api/live", { params: { trafficClass: "service_background", search } });
  expect(sampleResponse.ok()).toBeTruthy();
  const { events: sample } = await sampleResponse.json();
  expect(sample.length).toBeGreaterThan(0);
  const params = {
    search,
    route: sample[0].route,
    client: sample[0].client,
    channel: sample[0].channel,
    confidence: sample[0].confidence,
    pageSize: 1,
  };
  const [regularResponse, serviceResponse] = await Promise.all([
    request.get("/api/live", { params: { ...params, trafficClass: "service_background" } }),
    request.get("/api/live", { params: { ...params, trafficClass: "client", view: "service" } }),
  ]);
  expect(regularResponse.ok()).toBeTruthy();
  expect(serviceResponse.ok()).toBeTruthy();
  expect(serviceResponse.headers()["cache-control"]).toBe("no-store");
  expect(serviceResponse.headers()["server-timing"]).toMatch(/^events;dur=[0-9.]+$/);
  const regular = await regularResponse.json();
  const service = await serviceResponse.json();
  expect(Object.keys(service).sort()).toEqual(["events", "pagination", "view"]);
  expect(service.view).toBe("service");
  expect(service.pagination).toEqual(regular.pagination);
  expect(service.pagination.total).toBeGreaterThan(0);
  expect(service.events).toHaveLength(1);
  expect(service.events[0]).toEqual({
    id: regular.events[0].id,
    timestamp: regular.events[0].display_ts_utc || regular.events[0].event_ts_utc || regular.events[0].occurred_at,
    eventType: regular.events[0].event_type,
    origin: regular.events[0].origin,
    destination: expect.stringContaining(search),
    client: regular.events[0].client,
    channel: regular.events[0].channel,
    route: regular.events[0].route,
  });
  const emptyResponse = await request.get("/api/live", { params: { ...params, view: "service", page: 9999 } });
  expect(emptyResponse.ok()).toBeTruthy();
  expect(await emptyResponse.json()).toEqual({
    view: "service",
    events: [],
    pagination: { ...service.pagination, page: 9999 },
  });
});

test("desktop Live renders client activity while service rows load and can retry a failure", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop service section");
  let releaseFirstRequest!: () => void;
  const pending = new Promise<void>(resolve => { releaseFirstRequest = resolve; });
  let intercepted = 0;
  await page.route(serviceRequest, async route => {
    if (++intercepted === 1) {
      await pending;
      await route.fulfill({ status: 503, body: "Synthetic service error" });
    } else {
      await route.fulfill({
        json: { flows: [], events: [], pagination: { total: 0, page: 1, pageSize: 10, totalPages: 1 } },
      });
    }
  }, { times: 2 });

  const card = page.locator(".service-events-card");
  try {
    const firstRequest = page.waitForRequest(request => serviceRequest(new URL(request.url())));
    await page.goto("/live?search=ocsp.apple.com&servicePageSize=10");
    const query = new URL((await firstRequest).url()).searchParams;
    expect(query.get("search")).toBe("ocsp.apple.com");
    expect(query.get("page")).toBe("1");
    expect(query.get("pageSize")).toBe("10");
    await expect(page.getByRole("heading", { name: "Client activity summary" })).toBeVisible();
    await expect(card.getByRole("status")).toHaveText("Loading service/background events…");
    await expect(card.locator(".pagination")).toHaveCount(0);
  } finally {
    releaseFirstRequest();
  }
  await expect(card.getByRole("alert")).toHaveText("Could not load service/background events.");
  await expect(card.locator(".pagination")).toHaveCount(0);
  await card.getByRole("button", { name: "Retry" }).click();
  await expect(card.getByRole("alert")).toHaveText("Could not load service/background events.");
  await expect(card.locator(".pagination")).toHaveCount(0);
  const retryResponse = page.waitForResponse(response => serviceRequest(new URL(response.url())), { timeout: 15_000 });
  await card.getByRole("button", { name: "Retry" }).click();
  expect((await retryResponse).ok()).toBeTruthy();
  const row = card.locator("tbody tr").first();
  await expect(row.locator(".live-col-destination")).toContainText("ocsp.apple.com");
  await expect(row.locator(".live-col-time")).toHaveText(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);
  await expect(card.locator(".pagination")).toBeVisible();
});

test("a stalled service request times out with a retry action", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop service section");
  await page.clock.install();
  let releaseRequest!: () => void;
  const pending = new Promise<void>(resolve => { releaseRequest = resolve; });
  await page.route(serviceRequest, async route => {
    await pending;
    await route.abort();
  });
  const firstRequest = page.waitForRequest(request => serviceRequest(new URL(request.url())));
  const card = page.locator(".service-events-card");
  try {
    await page.goto("/live");
    await firstRequest;
    await expect(card.getByRole("status")).toBeVisible();
    await page.clock.fastForward(15_100);
    await expect(card.getByRole("alert")).toBeVisible();
    await expect(card.getByRole("button", { name: "Retry" })).toBeVisible();
  } finally {
    releaseRequest();
  }
});

test("mobile Live omits the desktop service request", async ({ page, isMobile }) => {
  test.skip(!isMobile, "mobile shell");
  const serviceRequests: string[] = [];
  page.on("request", request => {
    if (serviceRequest(new URL(request.url()))) serviceRequests.push(request.url());
  });
  await page.goto("/live");
  await expect(page).toHaveURL(/\/m\/live$/);
  await expect(page.getByRole("heading", { name: "Client activity summary" })).toBeVisible();
  const streamRequest = page.waitForRequest(request => new URL(request.url()).pathname === "/api/live/stream");
  await page.goto("/live?desktop=1");
  await streamRequest;
  await expect(page.locator(".service-events-card")).toHaveCount(0);
  expect(serviceRequests).toHaveLength(0);
});
