import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {collectorStatus} from './task-manager-prometheus-fixtures.ts';
import {taskNetwork,taskProcessList} from './task-manager-ui-fixtures.ts';

/*
 * The 작업 관리자 in a real browser (the UI audit harness: real routes and stylesheets in a desktop window frame): graph strip above
 * a fixed-height process table, the Windows-style 모니터, Prometheus-only 기록, and the live fallback without a collector (notice,
 * switch, no SQLite history requests).
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
type Override=(pathname:string,query:URLSearchParams)=>{status?:number;body:unknown}|null;
const collectorOff:Override=pathname=>pathname==='/api/system/task-manager/prometheus'?{body:collectorStatus('disabled')}:pathname.startsWith('/api/system/task-manager/prometheus/')?{status:503,body:{error:{code:'service_unavailable',message:'꺼짐'}}}:null;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('작업 관리자 in a browser',()=>{
 let browser:Browser,server:ViteDevServer,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-task-manager-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open({width=1200,height=860,mobile=false,override}:{width?:number;height?:number;mobile?:boolean;override?:Override}={}):Promise<{page:Page;requests:string[]}>{
  const page=await browser.newPage({viewport:mobile?{width,height:844}:{width:1680,height:1000},locale:'ko-KR'}),requests:string[]=[];
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const url=new URL(route.request().url());requests.push(url.pathname);
   if(route.request().headers().accept?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=override?.(url.pathname,url.searchParams)??answer('GET',url.pathname,url.searchParams);
   return route.fulfill({status:reply?.status??(reply?200:404),contentType:'application/json',body:JSON.stringify(reply?.body??{error:{code:'unmocked',message:'unmocked'}})});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent('/system/metrics')}&width=${width}&height=${height}${mobile?'&mobile=1':''}`);
  await page.waitForSelector('.tm-process-table tbody tr',{timeout:20_000});
  return {page,requests};
 }
 const tab=(page:Page,name:string)=>page.getByRole('tab',{name:new RegExp('^'+name+'$')}).first().click();

 it('puts the resource graphs above the process table and keeps every process on one 28px line',async()=>{
  const {page}=await open();
  await page.waitForSelector('.tm-tile .tm-graph-line');
  const layout=await page.evaluate(()=>{
   const strip=document.querySelector('.tm-strip')!.getBoundingClientRect(),table=document.querySelector('.tm-process-table')!.getBoundingClientRect();
   const rows=[...document.querySelectorAll('.tm-process-table tbody tr')].map(row=>Math.round(row.getBoundingClientRect().height));
   const command=document.querySelector<HTMLElement>('.tm-process-table .tm-command')!;
   return {stripAbove:strip.bottom<=table.top,tiles:[...document.querySelectorAll('.tm-tile-title')].map(node=>node.textContent),pressed:document.querySelector('.tm-tile[aria-pressed="true"] .tm-tile-title')?.textContent,
    rows:[...new Set(rows)],count:rows.length,commandClipped:command.scrollWidth>command.clientWidth,commandStyle:getComputedStyle(command).whiteSpace,commandTitle:command.title,commandText:command.textContent};
  });
  expect(layout.stripAbove).toBe(true);
  expect(layout.tiles).toEqual(['CPU','메모리','디스크','네트워크','GPU']);
  expect(layout.pressed).toBe('CPU');
  expect(layout.count).toBeGreaterThan(20);
  expect(layout.rows).toEqual([28]);
  expect(layout.commandStyle).toBe('nowrap');expect(layout.commandClipped).toBe(true);expect(layout.commandTitle).toBe(layout.commandText);
  // the memory tile selects the 메모리 tab, whose table sorts by memory
  await page.locator('.tm-tile',{hasText:'메모리'}).click();
  await expect.poll(()=>page.evaluate(()=>document.querySelector('[role=tab][aria-selected="true"]')?.textContent)).toBe('메모리');
  expect(await page.evaluate(()=>document.querySelector('.tm-process-table th[aria-sort="descending"]')?.textContent)).toContain('메모리');
  await page.close();
 },60_000);

 it('keeps the graphs, toolbar and sticky column header fixed while only the table body scrolls',async()=>{
  const {page}=await open();
  try{
   for(const name of ['CPU','메모리','디스크','네트워크']){
    await tab(page,name);
    const box=page.locator('.tm-process-list .mac-table-scroll');
    await box.evaluate(node=>{node.scrollTop=0;});
    const measure=()=>box.evaluate(node=>{
     const rect=node.getBoundingClientRect(),win=node.closest('.desktop-window')!.getBoundingClientRect();
     const top=(selector:string)=>document.querySelector(selector)!.getBoundingClientRect().top;
     const outer=[document.querySelector('.mac-content')!,document.querySelector('.desktop-window-content')!,document.scrollingElement!];
     return {fixed:['.tm-strip','.mac-toolbar','.tm-filters','.tm-process-table th'].map(top),row:top('.tm-process-table tbody tr'),scroll:node.scrollTop,
      fits:rect.bottom<=Math.min(win.bottom,innerHeight)&&win.bottom-rect.bottom<50,outer:outer.map(el=>[el.scrollTop,el.scrollHeight-el.clientHeight])};
    });
    const before=await measure();expect(before.fits).toBe(true);
    await box.hover();await page.mouse.wheel(0,380);
    await expect.poll(async()=>(await measure()).scroll).toBeGreaterThan(0);
    const after=await measure();expect(after.fixed).toEqual(before.fixed);expect(after.row).toBeLessThan(before.row);
    for(const [scroll,overflow] of after.outer){expect(scroll).toBe(0);expect(overflow).toBeLessThanOrEqual(1);}
   }
   await tab(page,'CPU');
   const first=page.locator('.tm-process-table tbody tr').first();
   await first.focus();await page.keyboard.press('End');
   const last=page.locator('.tm-process-table tbody tr').last();
   expect(await last.getAttribute('aria-selected')).toBe('true');
   expect(await last.evaluate(node=>{
    const row=node.getBoundingClientRect(),box=node.closest('.mac-table-scroll')!.getBoundingClientRect();
    return row.top>=node.closest('table')!.querySelector('th')!.getBoundingClientRect().bottom&&row.bottom<=box.bottom;
   })).toBe(true);
   await page.keyboard.press('Home');expect(await first.getAttribute('aria-selected')).toBe('true');
   if(process.env.UI_CHANGE_SHOTS){
    await page.locator('.tm-process-list .mac-table-scroll').evaluate(node=>{node.scrollTop=380;});
    await page.locator('#audit-window').screenshot({path:process.env.UI_CHANGE_SHOTS+'/task-manager-scroll.png'});
   }
  }finally{await page.close();}
 },60_000);

 it('keeps a long connection table inside the window with its filters and columns visible',async()=>{
  const network=taskNetwork();
  const {page}=await open({override:pathname=>pathname==='/api/system/task-manager/network'?{body:{...network,connections:Array.from({length:160},(_,i)=>({...network.connections[0]!,localPort:50000+i}))}}:null});
  try{
   await tab(page,'연결');
   const box=page.locator('.tm-network .mac-table-scroll');
   const measure=()=>box.evaluate(node=>({scroll:node.scrollTop,header:node.querySelector('th')!.getBoundingClientRect().top,
    filters:node.previousElementSibling!.getBoundingClientRect().top,bottom:node.getBoundingClientRect().bottom,
    windowBottom:node.closest('.desktop-window')!.getBoundingClientRect().bottom,outer:node.closest('.mac-content')!.scrollTop}));
   const before=await measure();expect(before.bottom).toBeLessThanOrEqual(before.windowBottom);
   await box.hover();await page.mouse.wheel(0,380);
   await expect.poll(async()=>(await measure()).scroll).toBeGreaterThan(0);
   expect(await measure()).toMatchObject({header:before.header,filters:before.filters,bottom:before.bottom,outer:0});
  }finally{await page.close();}
 },60_000);

 it('uses page scrolling instead of squeezing the process list in short windows or on a 390px phone',async()=>{
  for(const config of [{height:420},{width:390,mobile:true}]){
   const {page}=await open(config);
   try{
    const box=page.locator('.tm-process-list .mac-table-scroll');
    const before=await box.evaluate(node=>({height:node.clientHeight,overflow:node.scrollHeight-node.clientHeight}));
    expect(before.height).toBeGreaterThanOrEqual(144);expect(before.overflow).toBeLessThanOrEqual(1);
    await page.locator('.tm-process-table tbody tr').last().scrollIntoViewIfNeeded();
    expect(await box.evaluate(node=>[node.closest('.mac-content')!.scrollTop,node.closest('.desktop-window-content')!.scrollTop].some(scroll=>scroll>0))).toBe(true);
   }finally{await page.close();}
  }
 },60_000);

 it('hides a column no process has a value for (스레드 without thread counts)',async()=>{
  const {page}=await open({override:pathname=>pathname==='/api/system/task-manager/processes'?{body:{...taskProcessList(),rows:taskProcessList().rows.map(row=>({...row,threads:null}))}}:null});
  const heads=await page.evaluate(()=>[...document.querySelectorAll('.tm-process-table thead th')].map(th=>th.textContent));
  expect(heads.join('|')).not.toContain('스레드');expect(heads.join('|')).toContain('PID');
  await page.close();
 },60_000);

 it('lays the 모니터 out like Windows 성능: resource list, large graph, figures, per-processor grid',async()=>{
  const {page,requests}=await open();
  await tab(page,'모니터');
  const list=page.getByRole('tablist',{name:'성능 항목'});
  await expect.poll(async()=>(await list.getByRole('tab').allTextContents()).length).toBeGreaterThan(5);
  const items=await list.getByRole('tab').allTextContents();
  expect(items[0]).toMatch(/^CPU\d/);expect(items[1]).toMatch(/^메모리[\d.]+\/32 GB \(\d+%\)$/);
  expect(items.some(item=>/^디스크 0/.test(item))).toBe(true);expect(items.some(item=>/^네트워크 en0S: .+ R: /.test(item))).toBe(true);
  expect(items.some(item=>item.startsWith('Neural Engine'))).toBe(true);expect(items.some(item=>item.startsWith('Docker VM'))).toBe(true);
  expect(await page.locator('.tm-perf-head h2').textContent()).toBe('CPU');
  expect(await page.locator('.tm-stats-primary dt').allTextContents()).toEqual(expect.arrayContaining(['사용률','속도','작동 시간']));
  await page.getByRole('group',{name:'CPU 그래프'}).getByRole('button',{name:'논리 프로세서별'}).click();
  expect(await page.locator('.tm-core-cell').count()).toBe(10);
  await list.getByRole('tab',{name:/^디스크 0/}).click();
  expect(await page.locator('.tm-stats-primary dt').allTextContents()).toEqual(expect.arrayContaining(['활성 시간','평균 응답 시간','읽기 속도','쓰기 속도']));
  // every graph is a Prometheus range query; nothing reads the retired SQLite history
  expect(requests.some(path=>path.endsWith('/prometheus/query_range'))).toBe(true);
  expect(requests.some(path=>path.startsWith('/api/metrics/'))).toBe(false);
  await page.close();
 },60_000);

 it('on a phone the 모니터 goes list → detail and the strip scrolls sideways',async()=>{
  const {page}=await open({width:390,mobile:true});
  const strip=await page.evaluate(()=>{const node=document.querySelector('.tm-strip')!;return {display:getComputedStyle(node).display,overflow:getComputedStyle(node).overflowX};});
  expect(strip).toEqual({display:'flex',overflow:'auto'});
  await tab(page,'모니터');
  await expect.poll(()=>page.locator('.tm-perf').getAttribute('data-step')).toBe('list');
  expect(await page.locator('.tm-perf-detail').isVisible()).toBe(false);
  await page.getByRole('tablist',{name:'성능 항목'}).getByRole('tab',{name:/^메모리/}).click();
  expect(await page.locator('.tm-perf-list').isVisible()).toBe(false);
  expect(await page.locator('.tm-perf-head h2').textContent()).toBe('메모리');
  await page.getByRole('button',{name:'‹ 성능'}).click();
  expect(await page.locator('.tm-perf-list').isVisible()).toBe(true);
  await page.close();
 },60_000);

 it('without Prometheus: live samples only, a notice with a switch, no stored history anywhere',async()=>{
  const {page,requests}=await open({override:collectorOff});
  const notice=page.locator('.tm-source-fallback');
  await expect.poll(()=>notice.textContent()).toContain('수집기를 켜면 기록이 보입니다');
  expect(await notice.getByRole('button',{name:'Prometheus 수집기 켜기'}).isVisible()).toBe(true);
  // the strip still moves, from Control's 5 s sample
  expect(await page.locator('.tm-tile').first().locator('.tm-tile-value').textContent()).toMatch(/\d+%/);
  await tab(page,'모니터');
  expect(await page.locator('.tm-perf-detail .tm-source-fallback').textContent()).toContain('실시간 표본만');
  await tab(page,'기록');
  await expect.poll(()=>page.locator('.tmp-notice').textContent()).toContain('Prometheus 수집기가 꺼져 있습니다');
  expect(await page.getByRole('switch',{name:/수집기 켜기/}).or(page.getByLabel('수집기 켜기')).count()).toBeGreaterThan(0);
  expect(requests.some(path=>path.startsWith('/api/metrics/'))).toBe(false);
  await page.close();
 },60_000);
});
