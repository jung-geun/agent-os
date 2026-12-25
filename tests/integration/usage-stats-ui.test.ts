import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {ago,formatCost,formatTokens} from '../../apps/web/src/usage-stats.tsx';
import {usageStatsFixture} from './usage-stats-fixtures.ts';

describe('usage statistics formatting',()=>{
 it('writes tokens, costs and times compactly',()=>{
  expect([formatTokens(950),formatTokens(1530),formatTokens(184_000),formatTokens(8_420_000),formatTokens(2_300_000_000)]).toEqual(['950','1.5K','184K','8.4M','2.3B']);
  expect([formatCost(0),formatCost(0.0004),formatCost(14.823),formatCost(12345.6)]).toEqual(['$0','$0.0004','$14.82','$12,346']);
  expect([ago('2026-12-09T09:29:30.000Z','2026-12-09T09:30:00.000Z'),ago('2026-12-09T09:00:00.000Z','2026-12-09T09:30:00.000Z'),ago('2026-12-09T06:00:00.000Z','2026-12-09T09:30:00.000Z'),ago('2026-12-06T09:30:00.000Z','2026-12-09T09:30:00.000Z')]).toEqual(['방금','30분 전','3시간 전','3일 전']);
 });
});

// The real page, routes and stylesheets in Chrome (the ui-window-audit harness), answered by the usage fixture.
const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('사용량 통계 window in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,requests:string[]):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.clock.install({time:Date.parse('2026-12-09T09:30:00.000Z')});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const url=new URL(route.request().url());
   if(url.pathname==='/api/native-agent/stats'){requests.push(url.search);return route.fulfill({contentType:'application/json',body:JSON.stringify(usageStatsFixture(url.searchParams))});}
   if(url.pathname==='/api/me')return route.fulfill({contentType:'application/json',body:JSON.stringify({id:'owner:1'})});
   return route.fulfill({status:404,contentType:'application/json',body:'{}'});
  });
  await page.goto(`${base}/audit.html?path=%2Fstats&width=${width}&height=860`);
  await page.getByRole('heading',{name:'사용량 통계',level:1}).waitFor({timeout:20_000});
  await page.locator('.usage-kpi').first().waitFor({timeout:20_000});
  expect(errors).toEqual([]);
  return page;
 }
 const bars=(page:Page,tone:string)=>page.locator('.usage-chart-plot rect.usage-bar.tone-'+tone).count();

 it('switches the range, toggles the chart between requests, tokens and cost, and refreshes every 15s only while live',async()=>{
  const requests:string[]=[],page=await open(1200,requests);
  try{
   // 24 hours by default, in the browser's time zone (Seoul: UTC+9 → getTimezoneOffset -540).
   expect(requests[0]).toBe('?range=24h&tzOffset=-540');
   const day=usageStatsFixture(new URLSearchParams('range=24h'));
   await expect.poll(()=>page.locator('.usage-kpi-value').first().textContent()).toBe(formatCost(day.totals.cost));
   expect(await page.locator('.usage-chart-plot g').count()).toBe(day.series.length);
   expect(await page.getByRole('group',{name:'기간'}).getByRole('button',{name:'24시간'}).getAttribute('aria-pressed')).toBe('true');

   await page.getByRole('group',{name:'기간'}).getByRole('button',{name:'7일'}).click();
   await expect.poll(()=>requests.at(-1)).toBe('?range=7d&tzOffset=-540');
   const week=usageStatsFixture(new URLSearchParams('range=7d'));
   await expect.poll(()=>page.locator('.usage-chart-plot g').count()).toBe(week.series.length);
   await expect.poll(()=>page.locator('.usage-status-line').textContent()).toContain('7일');
   expect(await page.locator('.usage-kpi-value').first().textContent()).toBe(formatCost(week.totals.cost));
   expect(await page.getByRole('group',{name:'기간'}).getByRole('button',{name:'7일'}).getAttribute('aria-pressed')).toBe('true');

   const chart=page.locator('.usage-chart'),modes=page.getByRole('group',{name:'차트 기준'});
   expect(await chart.getAttribute('data-mode')).toBe('requests');
   expect(await bars(page,'ok')).toBeGreaterThan(0);
   expect(await page.locator('.usage-chart-plot').getAttribute('aria-label')).toBe('요청 수 추이, 일 단위');
   await modes.getByRole('button',{name:'토큰'}).click();
   expect(await chart.getAttribute('data-mode')).toBe('tokens');
   expect(await modes.getByRole('button',{name:'토큰'}).getAttribute('aria-pressed')).toBe('true');
   for(const tone of ['input','read','write','output'])expect(await bars(page,tone),tone).toBeGreaterThan(0);
   expect(await bars(page,'ok')).toBe(0);
   expect(await page.locator('.usage-chart-scale span').first().textContent()).toBe(formatTokens(Math.max(...week.series.map(bucket=>bucket.input+bucket.cacheRead+bucket.cacheWrite+bucket.output))));
   await modes.getByRole('button',{name:'비용'}).click();
   expect(await chart.getAttribute('data-mode')).toBe('cost');
   expect(await bars(page,'cost')).toBeGreaterThan(0);
   expect(await page.locator('.usage-chart-plot').getAttribute('aria-label')).toBe('API 환산 비용 추이, 일 단위');
   // Every bar names its bucket and value for a pointer or a screen reader.
   expect(await page.locator('.usage-chart-plot g title').first().textContent()).toMatch(/API 환산 \$/);

   // Live: another request after 15 seconds; paused: none.
   const before=requests.length;
   await page.clock.runFor(16_000);
   await expect.poll(()=>requests.length).toBeGreaterThan(before);
   await page.getByRole('button',{name:'실시간'}).click();
   expect(await page.getByRole('button',{name:'실시간'}).getAttribute('aria-pressed')).toBe('false');
   const paused=requests.length;
   await page.clock.runFor(46_000);
   await page.waitForTimeout(300);
   expect(requests.length).toBe(paused);

   // Sections: the model table lists every model, the errors list the failed request and runs.
   await page.getByRole('navigation',{name:'통계 구역'}).getByRole('button',{name:/^모델/}).click();
   expect(await page.locator('.usage-table tbody tr').count()).toBe(week.models.length);
   await page.getByRole('navigation',{name:'통계 구역'}).getByRole('button',{name:/^오류/}).click();
   expect(await page.locator('.usage-errors li').count()).toBe(week.errors.length);
  }finally{await page.close();}
 },120_000);

 it('shows an empty range without numbers it does not have, and saves the 1200px overview',async()=>{
  const requests:string[]=[],page=await open(1200,requests);
  try{
   const height=await page.locator('#audit-window').evaluate(frame=>{const content=document.getElementById('audit-content')!,value=Math.min(content.scrollHeight+46,4000);frame.style.setProperty('--window-h',value+'px');return value;});
   await page.setViewportSize({width:1680,height:Math.max(1000,height+20)});
   await page.waitForTimeout(200);
   await page.locator('#audit-window').screenshot({path:'/tmp/agentos-stats.png',animations:'disabled'});
   await page.getByRole('group',{name:'기간'}).getByRole('button',{name:'1시간'}).click();
   await expect.poll(()=>page.locator('.usage-kpi-value').first().textContent()).toBe('$0');
   expect(await page.locator('.usage-fact dd').evaluateAll(nodes=>nodes.map(node=>node.textContent))).toEqual(['0','0','0','0','—','—','—']);
   expect(await page.getByText('이 기간에 기록된 요청이 없습니다.').count()).toBeGreaterThan(0);
  }finally{await page.close();}
 },120_000);
});
