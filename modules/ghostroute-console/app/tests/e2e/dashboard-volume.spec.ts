import {test,expect} from '@playwright/test';

test('network totals stay separate from client filters on both home screens', async ({page, isMobile}, info) => {
  await page.goto(isMobile ? '/m' : '/?route=Direct&trafficClass=service_background');
  const coverage = page.locator('.channel-coverage');
  await expect(coverage.locator('summary')).toContainText('Partial coverage');
  await coverage.locator('summary').click();
  await expect(coverage.locator('[data-channel-status]')).toHaveCount(9);
  await expect(coverage.locator('[data-channel-status="unavailable"]')).toContainText('Channel anyT');
  await expect(coverage.locator('[data-channel-status="sampled"]')).toContainText('Channel B');
  await expect(coverage.locator('[data-channel-status="inactive"]')).toContainText('Channel Amn');
  for (const name of ['Home Wi-Fi/LAN', 'A/Home Reality', 'Channel B', 'Channel C', 'Channel D',
                      'Channel anyT', 'Channel Snell', 'Channel Amn', 'Channel M']) {
    await expect(coverage.getByText(name, {exact:true})).toBeVisible();
  }
  expect(await coverage.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await coverage.screenshot({path:info.outputPath('channel-coverage.png'),
    style: '.mobile-dock { visibility: hidden !important }'});
  await coverage.locator('summary').click();
  const panel = page.getByRole('region', {name:'Network traffic', exact:true});
  const wan = panel.getByRole('region', {name:'Internet (WAN)'});
  const lan = panel.getByRole('region', {name:'Local network (LAN)'});
  await expect(panel).toContainText('Today · Whole network');
  await expect(panel).toContainText('Only the period filter applies');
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
    await expect(panel).toContainText('This month · Whole network');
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
 await page.goto(isMobile?'/?desktop=1':'/');
 const chart=page.locator('svg[aria-label="Client traffic today chart"]');
 await expect(chart).toBeVisible();
 const line=(await chart.locator('.line-total').getAttribute('d'))!;
 const area=(await chart.locator('.area-total').getAttribute('d'))!;
 const lastLineX=Number([...line.matchAll(/[ML] ([\d.]+) [\d.-]+/g)].at(-1)![1]);
 const baselineX=Number(area.slice(line.length).match(/L ([\d.]+)/)![1]);
 expect(baselineX).toBe(lastLineX);
 await page.screenshot({path:test.info().outputPath('dashboard-client-volume.png'),fullPage:true});
});
