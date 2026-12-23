import { expect, test } from "@playwright/test";
import type { ServiceEventsPayload } from "../../src/app/live/service-display";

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

test("hydrating desktop Live does not issue a background service request", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop service section");
  const serviceRequests: string[] = [];
  page.on("request", request => {
    if (serviceRequest(new URL(request.url()))) serviceRequests.push(request.url());
  });
  const streamRequest = page.waitForRequest(request => new URL(request.url()).pathname === "/api/live/stream");
  await page.goto("/live");
  await streamRequest;
  await expect(page.locator("#service-events tbody tr").first()).toBeVisible();
  expect(serviceRequests).toHaveLength(0);
});

test.describe("Live without JavaScript", () => {
  test.use({ javaScriptEnabled: false, baseURL: "http://127.0.0.1:3218" });

  test("desktop renders service rows and exposes exact pagination in HTML", async ({ page, request, isMobile }) => {
    test.skip(isMobile, "desktop service section");
    const response = await request.get("/api/live?view=service&pageSize=50");
    expect(response.ok()).toBeTruthy();
    const service: ServiceEventsPayload = await response.json();
    expect(service.events.length).toBeGreaterThan(0);
    await page.goto("/live?eventsPage=2&eventsPageSize=20&activityPage=2&activityPageSize=25");
    await expect(page.getByRole("heading", { name: "Client activity summary" })).toBeVisible();

    const card = page.locator("#service-events");
    await expect(card.getByRole("heading", { name: "Service/background live events" })).toBeVisible();
    await expect(card.locator("tbody tr")).toHaveCount(service.events.length);
    await expect(card.locator(".live-col-destination strong")).toHaveText(service.events.map(row => row.destination));
    await expect(card.locator(".live-col-time").first()).toHaveText(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);

    expect(service.pagination.total).toBeGreaterThan(50);
    await expect(card.getByText("showing latest 50 matches")).toBeVisible();
    const exact = card.getByRole("link", { name: "Show exact total" });
    const next = card.getByRole("link", { name: "Next" });
    for (const [link, number] of [[exact, "1"], [next, "2"]] as const) {
      const href = new URL((await link.getAttribute("href"))!, page.url());
      expect(href.hash).toBe("#service-events");
      expect(href.searchParams.get("servicePage")).toBe(number);
      expect(href.searchParams.get("servicePageSize")).toBe("50");
      expect(href.searchParams.get("eventsPage")).toBe("2");
      expect(href.searchParams.get("eventsPageSize")).toBe("20");
      expect(href.searchParams.get("activityPage")).toBe("2");
      expect(href.searchParams.get("activityPageSize")).toBe("25");
    }
    await next.click();
    await expect(card.getByText(`showing ${Math.min(50, service.pagination.total - 50)} of ${service.pagination.total}`)).toBeVisible();
    await page.goto("/live?search=no-such-event.invalid");
    await expect(card.getByText("showing 0 of 0")).toBeVisible();
    await expect(card.getByRole("link", { name: "Show exact total" })).toHaveCount(0);
  });

  test("desktop SSR keeps exact filters and an empty out-of-range page", async ({ page, request, isMobile }) => {
    test.skip(isMobile, "desktop service section");
    const search = "ocsp.apple.com";
    const sampleResponse = await request.get("/api/live", { params: { view: "service", search } });
    expect(sampleResponse.ok()).toBeTruthy();
    const sample: ServiceEventsPayload = await sampleResponse.json();
    expect(sample.events.length).toBeGreaterThan(0);
    const filters = { search, route: sample.events[0].route, client: sample.events[0].client };
    const response = await request.get("/api/live", { params: { ...filters, view: "service", pageSize: 10 } });
    expect(response.ok()).toBeTruthy();
    const service: ServiceEventsPayload = await response.json();
    expect(service.events.length).toBeGreaterThan(0);
    const query = new URLSearchParams({ ...filters, servicePageSize: "10" });
    const card = page.locator("#service-events");

    await page.goto(`/live?${query}`);
    await expect(card.getByText(`showing ${service.events.length} of ${service.pagination.total}`)).toBeVisible();
    await expect(card.locator(".live-col-destination strong")).toHaveText(service.events.map(row => row.destination));

    query.set("servicePage", "9999");
    await page.goto(`/live?${query}#service-events`);
    await expect(card.getByText(`showing 0 of ${service.pagination.total}`)).toBeVisible();
    await expect(card.locator("tbody tr")).toHaveCount(0);
    const prev = new URL((await card.getByRole("link", { name: "Prev" }).getAttribute("href"))!, page.url());
    expect(prev.searchParams.get("servicePage")).toBe("9998");
    expect(prev.searchParams.get("search")).toBe(search);
    expect(prev.searchParams.get("route")).toBe(filters.route);
    expect(prev.searchParams.get("client")).toBe(filters.client);
  });

  test("mobile Live omits the desktop service section", async ({ page, isMobile }) => {
    test.skip(!isMobile, "mobile shell");
    await page.goto("/live");
    await expect(page).toHaveURL(/\/m\/live$/);
    await expect(page.getByRole("heading", { name: "Client activity summary" })).toBeVisible();
    await expect(page.locator("#service-events")).toHaveCount(0);
    await page.goto("/live?desktop=1&servicePage=2");
    await expect(page.getByRole("heading", { name: "Live event stream" })).toBeVisible();
    await expect(page.locator("#service-events")).toHaveCount(0);
  });
});
