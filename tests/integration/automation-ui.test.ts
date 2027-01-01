import type {AutomationApprovalCard} from '@agent-os/contracts/automation-approval';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {automationDeferredList,automationList,historyOf,ids} from './automation-ui-fixtures.ts';

/*
 * The 자동화 window in real Chrome with a mocked API: hook and cron lists, the on/off switch (PATCH), the cron preview with its
 * inline error, creating a monitor hook, "지금 실행" and the run history with output. The real route tree and stylesheets run in
 * the ui-window-audit harness; the API is answered here.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null).catch(()=>null);
if(!chrome)console.warn('automation-ui.test: Google Chrome is not available to Playwright; skipped.');

interface Call {method:string;url:string;body:unknown}
describe.skipIf(chrome===null)('자동화 window in real Chrome',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-automation-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(calls:Call[],width=1100,pending=false,approval?:AutomationApprovalCard,/** The project the morning briefing belongs to. */project?:{id:string;slug:string;name:string}):Promise<Page>{
  let approvals=approval?[approval]:[];
  const items=structuredClone((pending?automationDeferredList:automationList).items);
  if(project)Object.assign(items.find(item=>item.id===ids.daily)!,{projectId:project.id,project});
  const page=await browser.newPage({viewport:{width:approval?width:1200,height:1000},locale:'ko-KR',timezoneId:'Asia/Seoul'});
  page.setDefaultTimeout(5000);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   const body=request.postData()?JSON.parse(request.postData()!) as Record<string,unknown>:undefined;
   if(url.pathname==='/api/me')return json({id:'owner:1'});
   if(url.pathname==='/api/owner/session')return json({csrfToken:'test'});
   if(method!=='GET')calls.push({method,url:url.pathname,body});
   if(url.pathname==='/api/automations'&&method==='GET')return json({...automationList,items,approvals});
   if(url.pathname==='/api/automations/approvals/'+approval?.id&&method==='POST'){if(body?.decision==='trial')return json({message:'시험 실행 ok: 결과',waiting:true});approvals=[];return json({message:'처리했습니다.',waiting:false});}
   if(url.pathname==='/api/automations'&&method==='POST')return json({...items[0],id:'99999999-9999-4999-8999-999999999999',...body},201);
   if(url.pathname==='/api/automations/preview'){
    const expr=String(body?.expr);
    if(expr==='bad cron')return json({valid:false,error:'크론 식은 "분 시 일 월 요일" 다섯 칸이어야 합니다 (예: 0 9 * * MON-FRI).',timezone:'Asia/Seoul',expr,next:[]});
    return json({valid:true,error:null,timezone:'Asia/Seoul',expr,next:['2026-12-10T00:00:00.000Z','2026-12-11T00:00:00.000Z','2026-12-12T00:00:00.000Z','2026-12-13T00:00:00.000Z','2026-12-14T00:00:00.000Z']});
   }
   if(method==='DELETE'&&url.pathname==='/api/automations/'+ids.daily+'/deferred'){
    delete items.find(item=>item.id===ids.daily)!.deferred;return json({cancelled:true});
   }
   const history=/^\/api\/automations\/([^/]+)\/history$/.exec(url.pathname);
   if(history)return json(historyOf(history[1]!));
   const run=/^\/api\/automations\/([^/]+)\/run$/.exec(url.pathname);
   if(run&&method==='POST')return json({entry:{...automationList.history![0]!,id:'run-now',reason:'manual',status:'running',endedAt:null}},202);
   const one=/^\/api\/automations\/([^/]+)$/.exec(url.pathname);
   if(one&&method==='PATCH'){const item=items.find(candidate=>candidate.id===one[1]);Object.assign(item!,body);return json(item);}
   return json({error:{code:'unmocked',message:'unmocked '+url.pathname}},404);
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent('/automations')}&width=${width}&height=900`);
  await page.waitForSelector('#audit-content .automation-item',{timeout:20_000});
  return page;
 }

 it('keeps the exact approval card readable at a 390px Chrome viewport, runs a trial and refuses with a reason',async()=>{
  const calls:Call[]=[],approval:AutomationApprovalCard={id:'a-abcdef12345678',automationId:ids.daily,name:'검토할 작업',operation:'enable',ownerOnly:true,hash:'a'.repeat(64),expiresAt:'2099-12-31T00:00:00Z',details:'명령: printf '+ 'x'.repeat(600)+'\n다음 실행: 2026-12-26',next:[],perDay:1};
  const page=await open(calls,390,false,approval);
  try{
   const card=page.locator('.automation-approval-card');
   await card.waitFor();
   expect(await page.evaluate(()=>window.innerWidth)).toBe(390);
   expect(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
   expect(await card.getByRole('button',{name:'켜기',exact:true}).isVisible()).toBe(true);
   await card.getByRole('button',{name:'한 번 시험 실행'}).click();
   await card.getByText('시험 실행 ok: 결과').waitFor();
   await card.getByRole('button',{name:'거절',exact:true}).click();
   expect(await card.getByRole('button',{name:'이유와 함께 거절'}).isDisabled()).toBe(true);
   await card.getByLabel('거절 이유').fill('일정 중복');
   await card.getByRole('button',{name:'이유와 함께 거절'}).click();
   await card.waitFor({state:'detached'});
   expect(calls.map(call=>call.body)).toEqual([{decision:'trial',hash:approval.hash},{decision:'refuse',hash:approval.hash,reason:'일정 중복'}]);
  }finally{await page.close();}
 });

 it('lists hooks and cron jobs with Korean trigger summaries, built-in marks and the last run',async()=>{
  const page=await open([]);
  // Every tab says how many it holds.
  expect(await page.getByRole('tab').allTextContents()).toEqual(['훅3','크론2','웹훅1','메일0','실행 기록']);
  const text=(await page.locator('.automation-list').textContent())??'';
  expect(text).toContain('업그레이드 성공 시');
  expect(text).toContain('메모리 90% 초과 5분 지속');
  expect(text).toContain('에이전트가 만듦');
  expect(await page.locator('.automation-builtin').allTextContents()).toEqual(['기본','기본']);
  expect(await page.getByRole('switch').evaluateAll(nodes=>nodes.map(node=>(node as HTMLInputElement).checked))).toEqual([true,true,false]);
  await page.getByRole('tab',{name:'크론'}).click();
  const cron=(await page.locator('.automation-list').textContent())??'';
  expect(cron).toContain('매일 09:00 (Asia/Seoul)');
  expect(cron).toContain('평일 18:30 (Asia/Seoul)');
  expect(cron).toContain('다음 실행');
  expect(cron).toContain('성공');
  // Where each one reports: its own route by name, else the DM.
  expect(cron).toContain('보고#아침-브리핑 (테스트 서버)');
  expect(cron).toContain('보고관리자 DM (기본)');
  await page.close();
 });

 it('shows and cancels a pending retry without changing the saved option',async()=>{
  const calls:Call[]=[],page=await open(calls,1100,true);
  try{
   await page.getByRole('tab',{name:/^크론/}).click();
   await page.getByText('재시도 예약',{exact:true}).waitFor();
   await page.getByRole('button',{name:'편집',exact:true}).first().click();
   expect(await page.getByRole('checkbox',{name:'한도가 초기화되면 다시 실행'}).isChecked()).toBe(true);
   const editor=page.getByRole('region',{name:'자동화 수정'});
   await editor.getByLabel('이름',{exact:true}).fill('저장하지 않은 이름');
   await editor.getByRole('button',{name:'재시도 취소'}).click();
   await expect.poll(()=>page.getByRole('button',{name:'재시도 취소'}).count()).toBe(0);
   expect(await editor.getByLabel('이름',{exact:true}).inputValue()).toBe('저장하지 않은 이름');
   expect(calls).toContainEqual({method:'DELETE',url:'/api/automations/'+ids.daily+'/deferred',body:undefined});
  }finally{await page.close();}
 });
 it('an empty tab says where the others are, and a project keeps to its own',async()=>{
  const project='77777777-7777-4777-8777-777777777777',page=await open([],1100,false,undefined,{id:project,slug:'demo',name:'데모 프로젝트'});
  try{
   await page.getByRole('tab',{name:/^메일/}).click();
   const empty=page.locator('.automation-empty');
   expect(await empty.innerText()).toContain('등록된 메일 트리거가 없습니다. 다른 종류에는 있습니다.');
   await empty.getByRole('button',{name:'크론 2개 보기'}).click();
   expect(await page.locator('.automation-item').count()).toBe(2);
   await page.getByRole('combobox',{name:/^프로젝트/}).selectOption(project);
   await expect.poll(()=>page.locator('.automation-item').count()).toBe(1);
   expect(await page.locator('.automation-item').innerText()).toMatch(/아침 일정 브리핑[\s\S]*데모 프로젝트/);
   expect(await page.getByRole('tab').allTextContents()).toEqual(['훅0','크론1','웹훅0','메일0','실행 기록']);
   await page.getByRole('tab',{name:'실행 기록'}).click();
   await expect.poll(()=>page.locator('.automation-runs > li').count()).toBe(1);
  }finally{await page.close();}
 });
 it('switches an automation off with a PATCH',async()=>{
  const calls:Call[]=[];
  const page=await open(calls);
  await page.getByRole('switch',{name:/업그레이드 성공 후 결과 점검/}).click();
  await expect.poll(()=>calls.find(call=>call.method==='PATCH')).toMatchObject({url:'/api/automations/'+ids.upgrade,body:{enabled:false}});
  await page.getByRole('status').filter({hasText:'껐습니다'}).waitFor();
  await page.close();
 });

 it('previews the next five runs of a cron expression and shows the server error inline',async()=>{
  const page=await open([]);
  await page.getByRole('tab',{name:'크론'}).click();
  await page.getByRole('button',{name:'새 크론 작업'}).click();
  const preview=page.locator('.automation-preview');
  await expect.poll(()=>preview.locator('li').count()).toBe(5);
  await page.getByLabel('크론 식').fill('bad cron');
  await preview.getByRole('alert').waitFor();
  expect(await preview.textContent()).toContain('다섯 칸');
  await page.getByLabel('크론 식').fill('0 9 * * *');
  await expect.poll(()=>preview.locator('li').count()).toBe(5);
  await page.close();
 });

 it('creates a monitor hook and tells that agent-made commands start switched off',async()=>{
  const calls:Call[]=[];
  const page=await open(calls);
  await page.getByRole('button',{name:'새 훅'}).click();
  await page.getByLabel('조건 종류').selectOption('monitor');
  await page.getByLabel('이름',{exact:true}).fill('디스크 부족 경고');
  await page.getByLabel('항목').selectOption('disk_free');
  await page.getByLabel('기준값 (%)').fill('10');
  await page.getByLabel('지속 시간 (분)').fill('5');
  await page.getByLabel('작업 종류').selectOption('command');
  expect(await page.locator('.automation-note').textContent()).toContain('에이전트가 만든 명령 자동화는 꺼진 채로 만들어집니다');
  await page.getByLabel('명령 (bash)').fill('df -h / > /tmp/disk.txt');
  await page.getByRole('combobox',{name:/^Discord 알림/}).selectOption('failure');
  await page.getByRole('button',{name:'저장',exact:true}).click();
  await expect.poll(()=>calls.find(call=>call.method==='POST')).toMatchObject({url:'/api/automations',body:{
   name:'디스크 부족 경고',trigger:{type:'event',event:'monitor.disk_free',filter:[{field:'percent',op:'lt',value:10}],forSec:300},
   action:{type:'command',command:'df -h / > /tmp/disk.txt',timeoutSec:120},notify:{when:'failure',target:'dm'}}});
  await page.close();
 });

 it('runs an automation now',async()=>{
  const calls:Call[]=[];
  const page=await open(calls);
  await page.locator('.automation-item',{hasText:'메모리 사용률 경고'}).getByRole('button',{name:'지금 실행'}).click();
  await expect.poll(()=>calls.find(call=>call.url.endsWith('/run'))).toMatchObject({method:'POST',url:'/api/automations/'+ids.memory+'/run'});
  await page.getByRole('status').filter({hasText:'실행을 시작했습니다'}).waitFor();
  await page.close();
 });

 it('shows the run history with status, duration, output and the session link',async()=>{
  const page=await open([],420);
  await page.getByRole('tab',{name:'실행 기록'}).click();
  const rows=page.locator('.automation-runs > li');
  await expect.poll(()=>rows.count()).toBe(7);
  const first=rows.first();
  expect(await first.textContent()).toContain('아침 일정 브리핑');
  expect(await first.textContent()).toContain('성공');
  expect(await first.textContent()).toContain('2분');
  expect(await first.locator('pre').textContent()).toContain('14:00 배포 점검');
  expect(await first.locator('pre').evaluate(node=>getComputedStyle(node).fontFamily)).toMatch(/mono/i);
  expect(await first.getByRole('link',{name:'대화 열기'}).getAttribute('href')).toContain('session=bbbbbbbb-0000-4000-8000-000000000001');
  const failed=rows.filter({hasText:'평일 저녁 백업'}).first();
  expect(await failed.textContent()).toContain('실패');
  expect(await failed.textContent()).toContain('255');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
  await page.getByRole('combobox',{name:/^자동화/}).selectOption(ids.backup);
  await expect.poll(()=>page.locator('.automation-runs > li').count()).toBe(2);
  await page.close();
 },30_000);
});
