import {test,expect} from '@playwright/test';

test('network totals stay separate from client filters on both home screens', async ({page, isMobile}, info) => {
  await page.goto(isMobile ? '/m' : '/?route=Direct&trafficClass=service_background');
  await expect(page.locator('.meters')).toContainText('15.00 GB');
  await expect(page.locator('.sources')).not.toHaveAttribute('open', '');
  await page.locator('.sources summary').first().click();
  const panel = page.getByRole('region', {name:'Network traffic', exact:true});
  const wan = panel.getByRole('region', {name:'Internet (WAN)'});
  const lan = panel.getByRole('region', {name:'Local network (LAN)'});
  await expect(panel).toContainText('Today · Whole network');
  await expect(panel).toContainText('Only the period filter applies');
  await expect(panel).toContainText('WAN counts every crossing');
  await expect(panel).toContainText('2.00 GB excluded from client totals');
  await expect(wan.locator('dt')).toHaveText(['Total', 'Download', 'Upload']);
  await expect(wan.locator('dd')).toHaveText(['15.00 GB', '12.00 GB', '3.00 GB']);
  await expect(wan.locator('.network-split i')).toHaveAttribute('style', /width:\s*80%/);
  await expect(lan.locator('dd')).toHaveText('768.0 MB');
  await expect(lan).toContainText('Only transfers seen by the router');
  await expect(panel.locator('[data-status="observed"]')).toHaveCount(2);
  await expect(panel.locator('.network-columns')).toHaveCSS('display', 'grid');
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await panel.screenshot({path:info.outputPath('network-traffic.png')});
  if (!isMobile) {
    await page.goto('/?period=month');
    await page.locator('.sources summary').first().click();
    await expect(panel).toContainText('This month · Whole network');
    await expect(panel).not.toContainText('without a confirmed profile');
    const mskDay = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/Moscow',day:'numeric'}).format(new Date());
    if (Number(mskDay) > 1) await expect(panel.locator('[data-status="partial"]')).toHaveCount(2);
    await expect(wan.locator('dd').first()).toHaveText('15.00 GB');
    await expect(lan.locator('dd')).toHaveText('768.0 MB');
  }
});

test('dashboard total, chart and complete paginated client list reconcile',async({page,isMobile})=>{
 const response=await page.request.get('/api/dashboard?period=today&trafficClass=all&fresh=1');
 expect(response.ok()).toBeTruthy();
 const dashboard=await response.json();
 const coverage = dashboard.destination_attribution_coverage;
 expect(coverage.denominator).toBe('flow_detail');
 expect(coverage.observed_bytes).toBeGreaterThan(0);
 expect(coverage.unattributed_bytes).toBeGreaterThanOrEqual(0);
 expect(coverage.attributed_bytes).toBeGreaterThanOrEqual(0);
 expect(coverage.attributed_bytes + coverage.unattributed_bytes).toBe(coverage.observed_bytes);
 expect(coverage.coverage_pct).toBe(Math.round(coverage.attributed_bytes / coverage.observed_bytes * 1000) / 10);
 expect(dashboard.dashboard_analytics.trafficReconciliation.destinationEvidenceBytes).toBe(coverage.observed_bytes);
 let sum=0,pageNumber=1,totalPages=1;
 do {
   const result=await page.request.get(`/api/clients?period=today&trafficClass=all&pageSize=100&page=${pageNumber}&fresh=1`);
   expect(result.ok()).toBeTruthy();
   const payload=await result.json();totalPages=payload.totalPages;
   sum+=payload.clients.reduce((n:number,row:any)=>n+Number(row.total_bytes ?? row.bytes ?? 0),0);
   pageNumber++;
 }while(pageNumber<=totalPages);
 expect(dashboard.totals.observedBytes).toBe(sum);
 expect(dashboard.dashboard_analytics.trafficToday.totalBytes).toBe(sum);
 expect(dashboard.dashboard_analytics.trafficReconciliation.clientEvidenceBytes).toBe(sum);
 expect(dashboard.dashboard_analytics.channelTraffic.reduce((n:number,row:any)=>n+row.bytes,0)).toBe(sum);
 await page.goto(isMobile?'/m':'/');
 const flow = page.locator('[data-flow-coverage]');
 await expect(flow).toBeVisible();
 await expect(flow).toHaveAttribute('data-flow-coverage', String(coverage.observed_bytes));
 await expect(flow).toHaveAttribute('data-labelled-bytes', String(coverage.attributed_bytes));
 await expect(flow).toContainText('Flow sample');
 await expect(flow.locator("time")).toContainText("MSK");
 if (isMobile) await page.goto("/?desktop=1");
 const chart=page.locator('svg[aria-label="Client traffic today chart"]');
 await expect(chart).toBeVisible();
 const line=(await chart.locator('.line-total').getAttribute('d'))!;
 const area=(await chart.locator('.area-total').getAttribute('d'))!;
 const lastLineX=Number([...line.matchAll(/[ML] ([\d.]+) [\d.-]+/g)].at(-1)![1]);
 const baselineX=Number(area.slice(line.length).match(/L ([\d.]+)/)![1]);
 expect(baselineX).toBe(lastLineX);
 await page.screenshot({path:test.info().outputPath('dashboard-client-volume.png'),fullPage:true});
});

test('visible flow labels and client volume match the same prepared API window', async ({page, isMobile}) => {
  const response = await page.request.get('/api/dashboard?period=today&trafficClass=all');
  expect(response.ok()).toBe(true);
  const data = await response.json();
  const coverage = data.destination_attribution_coverage;
  expect(coverage.observed_bytes).not.toBe(data.totals.observedBytes);
  if (isMobile) await page.setViewportSize({width: 320, height: 640});
  await page.goto(isMobile ? '/m?period=month' : '/');
  const flow = page.locator('[data-flow-coverage]');
  const gib = (n: number) => `${(n / 2 ** 30).toFixed(2)} GB`;
  await expect(flow.locator('strong')).toHaveText(`${gib(coverage.attributed_bytes)} of ${gib(coverage.observed_bytes)}`);
  await expect(flow).toContainText(`with a destination label (${coverage.coverage_pct}%)`);
  await expect(flow.locator('time')).toHaveAttribute('datetime', data.generated_at);
  const total = page.locator(isMobile ? '.mobile-daily .mobile-total' : '.dashboard-split .split-total strong');
  await expect(total).toHaveText(gib(data.totals.observedBytes));
  if (!isMobile) {
    await expect(page.locator('.dashboard-split dl .legend-unknown dd')).toContainText(gib(data.totals.unknownBytes));
  }
  await page.locator('.sources summary').first().click();
  for (const card of [flow, total, page.locator('.network-traffic'), page.locator('.meters'), page.locator('#explore')]) {
    await expect(card).toBeVisible();
    expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  }
});

test('an empty class cannot borrow flow coverage from the previous period or hide WAN', async ({page, isMobile}) => {
  const desktop = isMobile ? '&desktop=1' : '';
  await page.goto('/?period=month' + desktop);
  const month = await (await page.request.get('/api/dashboard?period=month&trafficClass=all')).json();
  const sample = page.locator('[data-flow-coverage]');
  await expect(sample).toHaveAttribute('data-flow-coverage', String(month.destination_attribution_coverage.observed_bytes));
  await page.goto('/?period=today&trafficClass=service_background' + desktop);
  await expect(sample).toHaveCount(0);
  await expect(page.getByText('Flow sample unavailable for this period.')).toBeVisible();
  await expect(page.locator('.dashboard-split .split-total strong')).toHaveText('0 B');
  await page.locator('.sources summary').first().click();
  await expect(page.locator('.network-traffic')).toContainText('Today · Whole network');
  await expect(page.getByRole('region', {name:'Internet (WAN)'}).locator('dd').first()).toHaveText('15.00 GB');
  await page.goto('/?period=week' + desktop);
  await page.locator('.sources summary').first().click();
  const week = await (await page.request.get('/api/dashboard?period=week&trafficClass=all')).json();
  await expect(sample).toHaveAttribute('data-flow-coverage', String(week.destination_attribution_coverage.observed_bytes));
  await expect(page.locator('.network-traffic')).not.toContainText('without a confirmed profile');
});
