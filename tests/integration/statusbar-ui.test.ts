import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {usageStatsFixture} from './usage-stats-fixtures.ts';
import {statusbarFixture,type StatusbarVariant} from './statusbar-fixtures.ts';
import {collectorStatus} from './task-manager-prometheus-fixtures.ts';

/*
 * The desktop's top bar in a real Chrome. From 1440px (full layout) the agent items (에이전트, 구독 한도, 토큰) have their own
 * readouts beside the six system items; narrower they fold into one 에이전트 button whose popover switches between them, and the
 * brand text gives way. At every width nothing in the bar overlaps, overflows or is squeezed; each popover stays inside the
 * viewport; a conversation in the 에이전트 popover opens the agent chat on it; the bar reads the statusbar endpoint once on load.
 * Screenshots: /tmp/agentos-statusbar-<width>-<bar|agent|quota|tokens>.png.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const now=Date.parse('2026-12-09T09:30:00.000Z');
const systemItems=['cpu','memory','network','disk','sensors','host'];
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('agent items in the desktop top bar',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-statusbar-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/statusbar-ui-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,variant:StatusbarVariant='busy',height=900,capacity?:'known'|'missing',update?:Record<string,unknown>){
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  const errors:string[]=[],statusbar:string[]=[];
  page.on('pageerror',error=>errors.push(error.message.split('\n')[0]!));
  await page.clock.setFixedTime(new Date(now));
  await page.route(base+'/bar.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/statusbar-ui-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname==='/api/native-agent/statusbar'){
    statusbar.push(url.search);
    const fixture=statusbarFixture(now,variant);
    fixture.quota.usages?.providers[0]?.accounts.push({connectionId:'test-api',label:'API test account',plan:null,state:'unknown',checkedAt:null,preferred:false,cooling:false,windows:[],connectionKind:'api'});
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(fixture)});
   }
   if(update&&url.pathname==='/api/plugins/agent-update/progress')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(update)});
   if(url.pathname==='/api/native-agent/stats'){
    const data=usageStatsFixture(url.searchParams);
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...data,accounts:[{...data.totals,key:'test-api',label:'API test account',detail:'API',requests:2,unpriced:0,input:100,output:25,cacheRead:10,cacheWrite:5,cost:0.12}]})});
   }
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   if(capacity&&url.pathname==='/api/system/task-manager/prometheus')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(collectorStatus('disabled'))});
   if(capacity==='missing'&&url.pathname==='/api/system/metrics'&&reply){
    const body=reply.body as {host:{memory:object}};
    reply.body={...body,host:{...body.host,disk:null,memory:{...body.host.memory,breakdown:null}}};
   }
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(base+'/bar.html');
  await page.waitForSelector('.menubar-item[data-group="agent"]',{timeout:20_000});
  await expect.poll(()=>page.locator('.menubar-item[data-group="agent"]').first().getAttribute('aria-label')).toContain('실행 중인 대화 2개');
  await page.waitForTimeout(300);
  return {page,errors,statusbar};
 }
 /** The bar's controls in order, with their boxes and whether any is squeezed narrower than its content. */
 async function layout(page:Page){
  return page.evaluate(()=>{
   const bar=document.querySelector('.desktop-topbar')!;
   const shown=(node:Element)=>node.getClientRects().length>0&&getComputedStyle(node).display!=='none'&&getComputedStyle(node).visibility!=='hidden';
   const controls=[...bar.querySelectorAll<HTMLElement>(':scope > *, .menubar-status > *')].filter(node=>shown(node)&&!node.classList.contains('menubar-status')&&!node.matches('[popover]'));
   return {overflow:bar.scrollWidth-bar.clientWidth,viewport:innerWidth,
    brand:shown(bar.querySelector('.desktop-brand')!),
    controls:controls.map(node=>({name:node.dataset.item??node.className.split(' ')[0]!,left:node.getBoundingClientRect().left,right:node.getBoundingClientRect().right,
     clipped:[node,...node.querySelectorAll<HTMLElement>('.menubar-item-text')].some(element=>element.scrollWidth>element.clientWidth+1)})),
    items:[...bar.querySelectorAll<HTMLElement>('.menubar-status > .menubar-item')].map(node=>({item:node.dataset.item!,group:node.dataset.group!,text:node.innerText.replace(/\s+/g,' ').trim()}))};
  });
 }
 /** Problems an owner would see in the bar: overflow, a control outside the viewport, overlapping or squeezed controls. */
 async function problems(page:Page,width:number){
  const bar=await layout(page),found:string[]=[];
  if(bar.overflow>0)found.push('bar overflows by '+bar.overflow);
  for(const control of bar.controls){
   if(control.left<0||control.right>bar.viewport)found.push(control.name+' outside the viewport');
   if(control.clipped&&!control.name.startsWith('dos-spotlight'))found.push(control.name+' squeezed');
  }
  for(let index=1;index<bar.controls.length;index++)if(bar.controls[index]!.left<bar.controls[index-1]!.right-0.5)found.push(bar.controls[index]!.name+' overlaps '+bar.controls[index-1]!.name);
  return {bar,found:found.map(text=>text+' at '+width)};
 }
 async function checkLayout(page:Page,width:number){const {bar,found}=await problems(page,width);expect(found).toEqual([]);return bar;}
 const expanded=(width:number)=>width>=1440;
 async function popover(page:Page,width:number,item:'agent'|'quota'|'tokens'){
  const node=page.locator('.menubar-popover'),isOpen=()=>node.evaluate(element=>element.matches(':popover-open'));
  // With a popover open, pointing at another item already switches to it (and a click would close it again): start from closed.
  if(expanded(width)){if(await isOpen())await page.keyboard.press('Escape');await page.locator(`.menubar-item[data-item="${item}"]`).click();}
  else{
   if(!await isOpen())await page.locator('.menubar-item[data-group="agent"]').click();
   await expect.poll(isOpen).toBe(true);
   expect(await node.getByRole('tab').allInnerTexts()).toEqual(['에이전트','한도','토큰']);
   await node.getByRole('tab',{name:{agent:'에이전트',quota:'한도',tokens:'토큰'}[item],exact:true}).click();
  }
  await expect.poll(isOpen).toBe(true);
  await expect.poll(()=>node.getAttribute('data-item')).toBe(item);
  await page.waitForTimeout(250);
  const box=(await node.boundingBox())!;
  expect(box.x,item+' popover at '+width).toBeGreaterThanOrEqual(8);
  expect(box.x+box.width,item+' popover at '+width).toBeLessThanOrEqual(width-8);
  // Nothing in the popover is wider than the popover itself.
  expect(await node.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(0);
  return {node,text:(await node.innerText()).replace(/\s+/g,' ')};
 }


 for(const width of [760,1200,1600]){
  it(`fits the agent items into the bar at ${width}px and opens their popovers`,async()=>{
   const {page,errors,statusbar}=await open(width);
   try{
    const bar=await checkLayout(page,width);
    if(expanded(width)){
     expect(bar.items.map(entry=>entry.item)).toEqual(['agent','quota','tokens',...systemItems]);
     expect(bar.items.slice(0,3).map(entry=>entry.text)).toEqual(['에이전트 · 47분 2개 · 하위 3','5h 18% 7d 42%','1h 2.4M 오늘 18M']);
     // The quota item takes the colour of what is left: amber at 18%.
     expect(await page.locator('.menubar-item[data-item="quota"]').getAttribute('data-tone')).toBe('warn');
     expect(bar.brand).toBe(true);
    }else{
     // One 에이전트 button with the number of working conversations; the brand gives way.
     expect(bar.items.map(entry=>entry.group+':'+entry.item)).toEqual(['agent:agent',...systemItems.map(item=>'system:'+item)]);
     expect(await page.locator('.menubar-item[data-group="agent"] .menubar-item-count').innerText()).toBe('2');
     expect(bar.brand).toBe(false);
    }
    await page.screenshot({path:`/tmp/agentos-statusbar-${width}-bar.png`,clip:{x:0,y:0,width,height:60}});

    const agent=await popover(page,width,'agent');
    for(const value of ['오늘 실행 17회 · 활동 시간 3:12','2026.12 릴리스 준비와 마이그레이션 롤백 경로 검토','Discord','하위 에이전트','티어 heavy','에이전트 채팅 열기'])expect(agent.text).toContain(value);
    await page.screenshot({path:`/tmp/agentos-statusbar-${width}-agent.png`});
    // A conversation opens the agent chat on it (and closes the popover).
    await agent.node.getByRole('button',{name:/#release-planning 채널에서 받은 배포 일정 질문에 답하기 대화 열기/}).click();
    expect(await page.evaluate(()=>[window.__opened,window.__chat])).toEqual([['task-console'],['00000000-0000-4000-8000-000000000801']]);
    await expect.poll(()=>agent.node.evaluate(element=>element.matches(':popover-open'))).toBe(false);

    const quota=await popover(page,width,'quota');
    for(const value of ['가장 빠듯한 곳 · Claude 5h','owner@example.invalid','7d Opus','다음 실행','ChatGPT · Codex','Gemini','아직 한도를 읽지 않았습니다.','AI 프로바이더 열기'])expect(quota.text).toContain(value);
    expect(await quota.node.locator('[role="meter"]').count()).toBe(7);
    const apiRow=quota.node.locator('li').filter({hasText:'API test account'});
    await expect.poll(()=>apiRow.innerText()).toContain('140 토큰');
    expect(await apiRow.locator('.statusbar-api-usage').getAttribute('title')).toContain('추정 비용 $0.12');
    expect(await apiRow.innerText()).not.toContain('한도를 읽지 않았습니다');
    await page.screenshot({path:`/tmp/agentos-statusbar-${width}-quota.png`});

    const tokens=await popover(page,width,'tokens');
    for(const value of ['토큰 사용량','1시간','오늘','7일','캐시 읽기','API 환산','최근 24시간 · 시간별','자세히 → 사용량 통계 앱'])expect(tokens.text).toContain(value);
    expect(await tokens.node.locator('.statusbar-spark rect').count()).toBe(24);
    await page.screenshot({path:`/tmp/agentos-statusbar-${width}-tokens.png`});
    await tokens.node.getByRole('button',{name:'자세히 → 사용량 통계 앱'}).click();
    expect(await page.evaluate(()=>window.__opened.at(-1))).toBe('usage-stats');

    // One read on load; the bar polls once a minute, never on every popover.
    expect(statusbar).toEqual(['?background=1&storedQuota=1&waitReasons=1&tzOffset=-540']);
    expect(errors).toEqual([]);
   }finally{await page.close();}
  },60_000);
 }

 it('shows one Gemini group with the API key and the Antigravity windows, inside the popover at every width, light and dark',async()=>{
  for(const variant of ['gemini','gemini-stale','gemini-failed'] as const)for(const scheme of ['light','dark'] as const){
   const {page,errors}=await open(1600,variant);
   try{
    await page.evaluate(value=>{document.documentElement.dataset.colorScheme=value;document.documentElement.style.colorScheme=value;},scheme);
    for(const width of [1600,760,390,320]){
     await page.setViewportSize({width,height:900});await page.waitForTimeout(250);
     const {node,text}=await popover(page,width,'quota');
     const section=node.locator('.statusbar-quota').filter({hasText:'Gemini API 키'});
     expect(await section.count()).toBe(1);
     expect(await section.locator('h3').innerText()).toBe('Gemini · 계정 2개');
     expect(await section.locator('.statusbar-account > span:first-child').allInnerTexts()).toEqual(['Gemini API 키','Gemini (Antigravity CLI)']);
     const labels=await section.locator('.statusbar-window > span:first-child').allInnerTexts();
     expect(labels).toEqual(variant==='gemini-failed'?[]:['5h','7d']);
     expect(await section.getByRole('meter').count()).toBe(variant==='gemini'?2:0);
     expect(text).not.toContain('Claude·GPT');
     expect(await node.locator('.statusbar-shared-quota').count()).toBe(variant==='gemini-failed'?0:2);
     expect(await section.locator('.statusbar-shared-quota').count()).toBe(0);
     if(variant==='gemini')for(const reset of ['4h 뒤 초기화','3d 4h 뒤 초기화'])expect(text).toContain(reset);
     // A label is one line, and the bars of the Gemini account stand where those of the other accounts do.
     expect(await section.locator('.statusbar-window > span:first-child').evaluateAll(cells=>cells.every(cell=>cell.getClientRects().length===1&&cell.getBoundingClientRect().height<20))).toBe(true);
     if(variant==='gemini'){
      const left=(bars:ReturnType<typeof node.locator>)=>bars.evaluateAll(items=>[...new Set(items.map(item=>Math.round(item.getBoundingClientRect().left)))]);
      expect(await left(section.getByRole('meter'))).toEqual(await left(node.locator('.statusbar-quota').filter({hasText:'ChatGPT · Codex'}).getByRole('meter')));
     }
     if(variant==='gemini-stale'){expect(text).toContain('이전 98%');expect(text).toContain('오래된 기록 (3시간 5분 전)');}
     if(variant==='gemini-failed')expect(text).toContain('한도를 읽지 못했습니다 (4분 전): 로그인 필요');
     // No label, value or reset line leaves the card or is cut.
     expect(await section.evaluate(card=>{const edge=card.getBoundingClientRect();return [...card.querySelectorAll<HTMLElement>('.statusbar-window > *:not(.statusbar-meter), .statusbar-empty')].filter(cell=>{const box=cell.getBoundingClientRect();return box.left<edge.left-0.5||box.right>edge.right+0.5||cell.scrollWidth>cell.clientWidth+1;}).map(cell=>cell.innerText);}),variant+' at '+width).toEqual([]);
     await page.screenshot({path:`/tmp/agentos-statusbar-${width}-${variant}-${scheme}.png`});
    }
    expect(errors).toEqual([]);
   }finally{await page.close();}
  }
 },180_000);

 it('renders memory percentage and capacity, disk capacity and honest missing values',async()=>{
  for(const missing of [false,true]){
   const {page}=await open(1440,'busy',900,missing?'missing':'known');
   try{
    const disk=page.locator('.menubar-item[data-item="disk"]'),memory=page.locator('.menubar-item[data-item="memory"]');
    await expect.poll(()=>memory.locator('strong').textContent()).toBe(missing?'—':'69% · 22 / 32 GB');
    await expect.poll(()=>disk.locator('strong').textContent()).toBe(missing?'—':'734 / 994 GB');
    expect(await disk.getAttribute('title')).toContain('APFS 회수 가능 공간');
    expect(await disk.getAttribute('aria-label')).toContain(missing?'측정 불가':'734 / 994 GB');
    if(!missing&&process.env.UI_CHANGE_SHOTS)await page.locator('.desktop-topbar').screenshot({path:process.env.UI_CHANGE_SHOTS+'/menubar-capacity.png'});
   }finally{await page.close();}
  }
 },60_000);

 // With the item of a running AgentOS update in it (update-indicator.tsx) as well: it comes at any time, into a bar that is full.
 for(const updating of [false,true])it('keeps the bar free of overlap at every layout boundary'+(updating?', an update running':''),async()=>{
  const at=new Date(now).toISOString();
  const {page,errors}=await open(1600,'busy',900,undefined,updating?{format:1,now:at,running:'1.0.0',drain:null,blocked:null,update:{id:'u',kind:'apply',trigger:'automatic',from:'1.0.0',to:'1.1.0',mode:'restart',state:'running',detailed:true,
   stages:[{name:'download',state:'active',startedAt:at,endedAt:null}],download:{received:45*1048576,total:100*1048576},waiting:false,restarted:null,reason:null,startedAt:at,finishedAt:null}}:undefined);
  try{
   if(updating){
    await expect.poll(()=>page.locator('.update-indicator').getAttribute('aria-label')).toBe('AgentOS 1.1.0 업데이트 · 다운로드 45% (45 / 100 MB) · 설정 › 업데이트 열기');
    await page.locator('.update-indicator').click();expect(await page.evaluate(()=>window.__opened)).toContain('control-panel/agent-settings/update');
   }else expect(await page.locator('.update-indicator').count()).toBe(0);
   for(const [width,height] of [[1920,1080],[1440,900],[1439,900],[1280,800],[1100,900],[1099,900],[984,900],[983,900],[720,900],[719,900],[600,900],[599,900],[420,860],[390,844],[1600,760]] as const){
    await page.setViewportSize({width,height});
    await page.waitForTimeout(200);
    const bar=await checkLayout(page,width);
    const folded=bar.items.filter(entry=>entry.group==='agent').length===1;
    expect(folded,'agent items folded at '+width+'x'+height).toBe(!(width>=1440&&height>760));
   }
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('shows the Neural Engine under GPU in the sensors popover, inside the viewport on desktop and phone widths',async()=>{
  const {page,errors}=await open(1600);
  try{
   const node=page.locator('.menubar-popover'),isOpen=()=>node.evaluate(element=>element.matches(':popover-open'));
   for(const [width,height] of [[1600,900],[760,900],[390,844]] as const){
    if(await isOpen())await page.keyboard.press('Escape');
    await page.setViewportSize({width,height});await page.waitForTimeout(250);
    const single=await page.locator('.menubar-status[data-layout="single"]').count()>0;
    if(single){await page.locator('.menubar-status > .menubar-item').nth(1).click();await expect.poll(isOpen).toBe(true);await node.locator('[role="tab"][id$="sensors"]').click();}
    else await page.locator('.menubar-item[data-item="sensors"]').click();
    await expect.poll(isOpen).toBe(true);await expect.poll(()=>node.getAttribute('data-item')).toBe('sensors');
    await page.waitForTimeout(250);
    const text=(await node.innerText()).replace(/\s+/g,' ');
    for(const value of ['GPU · Neural Engine','GPU 사용률','Neural Engine','0.96 W','작동 중','16코어','시스템 전력','작업 관리자 열기'])expect(text,'sensors popover at '+width).toContain(value);
    const box=(await node.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width);
    expect(await node.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(0);
    // No row value is squeezed narrower than its text.
    expect(await node.evaluate(element=>[...element.querySelectorAll<HTMLElement>('.menubar-row dd, .menubar-row dt')].filter(cell=>cell.scrollWidth>cell.clientWidth+1).map(cell=>cell.innerText))).toEqual([]);
    // The GPU chip stays "GPU n%"; its accessible name also reads the Neural Engine (phones fold it into one system button).
    if(!single)expect(await page.locator('.menubar-item[data-item="sensors"]').getAttribute('aria-label')).toContain('Neural Engine 0.96 W');
    await page.screenshot({path:`/tmp/agentos-statusbar-${width}-sensors.png`});
   }
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);


 // ---- System items from the collector (system-metrics-query.tsx) ----------------------------------------------------------------
 type Logged={path:string;mode:'instant'|'range'|null;statusbar:boolean;at:number};
 /** The bar (and with `widget` the 시스템 리소스 widget) with every metrics request logged; `collector:'disabled'` answers like an install without it. */
 async function openMetrics(width:number,{widget=false,collector='running' as 'running'|'disabled'}={}){
  const page=await browser.newPage({viewport:{width,height:900},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  const errors:string[]=[],requests:Logged[]=[];
  page.on('pageerror',error=>errors.push(error.message.split('\n')[0]!));
  // A history left by an earlier version in this tab: removed once, never written again.
  await page.addInitScript(()=>{try{sessionStorage.setItem('agent-os.system-metrics.history.v1','[]');}catch{/* */}});
  await page.route(base+'/bar.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/statusbar-ui-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname==='/api/native-agent/statusbar')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(statusbarFixture(now))});
   if(url.pathname==='/api/system/metrics'||url.pathname.startsWith('/api/system/task-manager/prometheus'))
    requests.push({path:url.pathname,mode:url.pathname.endsWith('/query_range')?'range':url.pathname.endsWith('/query')?'instant':null,statusbar:(url.searchParams.get('query')??'').includes('"k", "age"'),at:Date.now()});
   if(collector==='disabled'&&url.pathname==='/api/system/task-manager/prometheus')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(collectorStatus('disabled'))});
   if(collector==='disabled'&&url.pathname.startsWith('/api/system/task-manager/prometheus/'))return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'service_unavailable',message:'Prometheus가 꺼져 있습니다.'}})});
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(base+'/bar.html'+(widget?'?widget=1':''));
  await page.waitForSelector('.menubar-item[data-item="cpu"]',{timeout:20_000});
  const prom=()=>requests.filter(entry=>entry.mode!==null);
  if(collector==='running')await expect.poll(()=>prom().length,{timeout:10_000}).toBeGreaterThan(0);
  await expect.poll(()=>page.locator('.menubar-item[data-item="cpu"]').getAttribute('data-state'),{timeout:10_000}).toBe('ok');
  return {page,errors,requests,prom};
 }
 const chipValue=(page:Page,item:string)=>page.locator(`.menubar-item[data-item="${item}"] .menubar-item-text strong`).innerText();
 async function openSystemPopover(page:Page,item:string){
  const node=page.locator('.menubar-popover');
  await page.locator(`.menubar-item[data-item="${item}"]`).click();
  await expect.poll(()=>node.evaluate(element=>element.matches(':popover-open'))).toBe(true);
  return node;
 }
 const text=async(locator:import('playwright').Locator)=>(await locator.innerText()).replace(/\s+/g,' ');

 it('items, popover and widget read one shared collector query per scrape, a range only while graphs are on screen',async()=>{
  const {page,errors,requests,prom}=await openMetrics(1600,{widget:true});
  try{
   // The widget's graphs are on screen: the one query is the range over the graph window, and it is the status-bar query.
   await expect.poll(()=>prom().some(entry=>entry.mode==='range')).toBe(true);
   const widget=page.locator('.desktop-resource-widget');
   await expect.poll(()=>text(widget.locator('.desktop-resource-sampling'))).toBe('Prometheus · 5초 수집');
   await expect.poll(()=>widget.locator('.metric-graph path').count()).toBeGreaterThan(0);
   const popover=await openSystemPopover(page,'cpu');
   await expect.poll(()=>text(popover.locator('.menubar-sampling'))).toBe('Prometheus · 5초 수집');
   await expect.poll(()=>popover.locator('.metric-stacked-graph path').count()).toBeGreaterThan(0);
   // The same numbers everywhere, from the same answer.
   // (Read again when a scrape came between two of the readings.)
   await expect.poll(async()=>{
    const number=(value:string)=>String(Math.round(Number(value.replace(/[^\d.]/g,''))));
    return new Set([number(await chipValue(page,'cpu')),number(await popover.locator('.menubar-hero-value').innerText()),number(await widget.locator('[data-metric="cpu"] .desktop-resource-value').innerText())]).size;
   }).toBe(1);
   const start=Date.now();await page.waitForTimeout(11_000);
   const window=prom().filter(entry=>entry.at>=start);
   // One request per 5 s scrape (two or three in 11 s), all of them the shared status-bar query.
   expect(window.length).toBeGreaterThanOrEqual(2);expect(window.length).toBeLessThanOrEqual(3);
   expect(prom().every(entry=>entry.statusbar)).toBe(true);
   // Control's snapshot only fills what Prometheus has no series for: every 30 s, so at most one more in that window.
   expect(requests.filter(entry=>entry.path==='/api/system/metrics'&&entry.at>=start).length).toBeLessThanOrEqual(1);
   await page.screenshot({path:'/tmp/agentos-statusbar-1600-prometheus.png'});
   expect(await page.evaluate(()=>Object.keys(sessionStorage))).toEqual([]);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('the items alone send the instant query; a graph popover switches to the range and back',async()=>{
  const {page,errors,prom}=await openMetrics(1600);
  try{
   await page.waitForTimeout(500);
   expect(prom().map(entry=>entry.mode)).toEqual(['instant']);
   expect(await page.locator('.menubar-item[data-item="cpu"]').getAttribute('aria-label')).toMatch(/^CPU \d+%$/);
   await openSystemPopover(page,'network');
   await expect.poll(()=>prom().at(-1)?.mode).toBe('range');
   await page.keyboard.press('Escape');
   const closed=prom().length;
   await expect.poll(()=>prom().slice(closed).some(entry=>entry.mode==='instant'),{timeout:8000}).toBe(true);
   expect(prom().slice(closed).every(entry=>entry.mode==='instant')).toBe(true);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('stops every metrics request while the tab is hidden and resumes when it is shown',async()=>{
  const {page,errors,requests}=await openMetrics(1600,{widget:true});
  try{
   const setHidden=(hidden:boolean)=>page.evaluate(value=>{Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>value?'hidden':'visible'});document.dispatchEvent(new Event('visibilitychange'));},hidden);
   await setHidden(true);await page.waitForTimeout(300);
   const hiddenAt=requests.length;
   await page.waitForTimeout(11_000);
   expect(requests.slice(hiddenAt)).toEqual([]);
   await setHidden(false);
   await expect.poll(()=>requests.slice(hiddenAt).some(entry=>entry.mode==='range'),{timeout:8000}).toBe(true);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('without the collector: Control\'s snapshot as current values, one line with the switch where the graphs were, nothing stored',async()=>{
  const {page,errors,requests}=await openMetrics(1600,{widget:true,collector:'disabled'});
  try{
   // The snapshot's own numbers (ui-window-audit-fixtures: CPU 42.5%, GPU 18%).
   await expect.poll(()=>chipValue(page,'cpu')).toBe('43%');
   expect(await chipValue(page,'sensors')).toBe('18%');
   const widget=page.locator('.desktop-resource-widget');
   expect(await text(widget.locator('.desktop-resource-sampling'))).toBe('수집기 꺼짐 · 현재 값만');
   expect(await text(widget.locator('.metric-history-off'))).toContain('수집기를 켜면 기록이 보입니다.');
   expect(await widget.getByRole('button',{name:'수집기 켜기'}).count()).toBe(1);
   expect(await widget.locator('.metric-graph').count()).toBe(0);
   for(const item of ['cpu','memory','network','sensors']){
    if(await page.locator('.menubar-popover').evaluate(element=>element.matches(':popover-open')))await page.keyboard.press('Escape');
    const popover=await openSystemPopover(page,item);
    await expect.poll(()=>popover.getAttribute('data-item')).toBe(item);
    expect(await text(popover.locator('.menubar-sampling')),item).toBe('수집기 꺼짐 · 현재 값만');
    expect(await text(popover.locator('.metric-history-off')),item).toContain('수집기를 켜면 기록이 보입니다.');
    expect(await popover.locator('.metric-graph').count(),item).toBe(0);
    if(item==='cpu')await page.screenshot({path:'/tmp/agentos-statusbar-1600-collector-off.png'});
   }
   // Never a PromQL query against a collector that is off; Control's snapshot every 5 s.
   const start=Date.now();await page.waitForTimeout(11_000);
   expect(requests.filter(entry=>entry.mode!==null)).toEqual([]);
   const snapshots=requests.filter(entry=>entry.path==='/api/system/metrics'&&entry.at>=start).length;
   expect(snapshots).toBeGreaterThanOrEqual(2);expect(snapshots).toBeLessThanOrEqual(3);
   expect(await page.evaluate(()=>Object.keys(sessionStorage))).toEqual([]);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);

 it('shows a spent subscription in red and gives phones one 에이전트 button with its own segments',async()=>{
  const {page,errors}=await open(1600,'tight');
  try{
   expect(await page.locator('.menubar-item[data-item="quota"]').getAttribute('data-tone')).toBe('bad');
   expect(await page.locator('.menubar-item[data-item="quota"] .menubar-item-badge').count()).toBe(1);
   const color=await page.locator('.menubar-item[data-item="quota"] .menubar-item-text span').first().evaluate(node=>getComputedStyle(node).color);
   expect(color).toBe('rgb(179, 38, 47)');
   await page.setViewportSize({width:420,height:860});
   await page.waitForTimeout(300);
   const buttons=page.locator('.menubar-status[data-layout="single"] > .menubar-item');
   expect(await buttons.count()).toBe(2);
   // The folded group carries the spent quota as a red count.
   expect(await buttons.first().locator('.menubar-item-count').getAttribute('data-attention')).toBe('true');
   await buttons.first().click();
   const sheet=page.locator('.menubar-popover');
   await expect.poll(()=>sheet.evaluate(element=>element.matches(':popover-open'))).toBe(true);
   expect(await sheet.getByRole('tab').allInnerTexts()).toEqual(['에이전트','한도','토큰']);
   await sheet.getByRole('tab',{name:'한도'}).click();
   expect(await sheet.innerText()).toContain('구독 한도');
   await page.screenshot({path:'/tmp/agentos-statusbar-420-quota.png'});
   // The system button keeps its six segments.
   await page.keyboard.press('Escape');
   await buttons.nth(1).click();
   await expect.poll(()=>sheet.getByRole('tab').count()).toBe(6);
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },60_000);
});
