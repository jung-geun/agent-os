import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page,type Route} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeStatus,UpgradeStep} from '@agent-os/contracts/upgrade';

/*
 * A whole upgrade as the owner's open desktop sees it, in a real Chrome against a scripted Control: approved elsewhere (Discord or
 * another tab), the drain step with its progress, a burst of rate-limited answers (the 429s that froze the overlay of upgrade
 * 7a072782 on its first view), the runner's steps, Control going down (connection refused, then 502 from the proxy) and coming back
 * as a new build. The page must follow every step, say "업데이트 완료" and reload itself exactly once. Also: a tab opened during the
 * drain, a restart after which the API keeps refusing (the new build id alone must trigger the reload), a rollback (no reload, the
 * reason is shown) and an upgrade that stopped reporting (a way out after 3 minutes without news).
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
const id='7a072782-6d6a-41cf-8e3f-ff53f5697c40';
const iso=(ms:number)=>new Date(ms).toISOString();

interface Fake {
 /** up: answers; down: connection refused; gateway: the proxy answers 502 for everything. */
 mode:'up'|'down'|'gateway';
 /** When set, /api/upgrade answers with this HTTP status (429 rate limit, 401 session lost, 500). */
 apiStatus:number|null;
 build:string;item:UpgradeProposal|null;
 requests:{upgrade:number;health:number;navigations:number;index:number};
}
const fake:Fake={mode:'up',apiStatus:null,build:'AAAA',item:null,requests:{upgrade:0,health:0,navigations:0,index:0}};
function reset(){Object.assign(fake,{mode:'up',apiStatus:null,build:'AAAA',item:null,requests:{upgrade:0,health:0,navigations:0,index:0}});}
function begin(state:UpgradeProposal['state'],decidedAt=Date.now()){
 fake.item={id,proposer:'agent',summary:'채팅 출력 개선',createdAt:iso(decidedAt-120_000),expiresAt:iso(decidedAt+3_600_000),decidedAt:iso(decidedAt),files:[],totalBytes:0,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps:[],result:null};
}
/** Like the runner's addStep: a step's 'running' entry is replaced by its next entry. */
function step(name:UpgradeStep['name'],state:UpgradeStep['state'],detail='',at=Date.now()){
 const item=fake.item!;
 item.steps=[...item.steps.filter(entry=>!(entry.name===name&&entry.state==='running')),{name,state,detail,at:iso(at)}];
}
function status():UpgradeStatus{
 const item=fake.item;
 return {busy:item!==null&&(item.state==='approved'||item.state==='running'),candidate:null,items:item?[structuredClone(item)]:[]};
}

describe.skipIf(chrome===null)('upgrade overlay through a whole upgrade with a restart',()=>{
 let server:ViteDevServer,browser:Browser,context:BrowserContext,page:Page,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60_000);
 afterAll(async()=>{await context?.close();await server?.close();await browser?.close();});

 const gate=(route:Route)=>fake.mode==='down'?route.abort('connectionrefused').then(()=>true):fake.mode==='gateway'?route.fulfill({status:502,contentType:'text/html',body:'<h1>502 Bad Gateway</h1>'}).then(()=>true):Promise.resolve(false);
 async function open(){
  await context?.close();
  context=await browser.newContext({viewport:{width:1000,height:900}});
  // Every step state and headline the overlay ever showed, kept across the reload (sessionStorage) so the test can check them.
  await context.addInitScript(()=>{
   const seen=new Set<string>(JSON.parse(sessionStorage.getItem('test:seen')??'[]') as string[]);
   const note=()=>{
    const before=seen.size;
    for(const item of document.querySelectorAll('dialog.upgrade-overlay li[data-step]'))seen.add(item.getAttribute('data-step')+':'+item.getAttribute('data-state'));
    const title=document.querySelector('dialog.upgrade-overlay h2')?.textContent;
    if(title)seen.add('title:'+title.replace(/\d+/g,'#'));
    if(seen.size!==before)sessionStorage.setItem('test:seen',JSON.stringify([...seen]));
   };
   new MutationObserver(note).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
  });
  await context.route(url=>new URL(url).pathname==='/',async route=>{
   if(route.request().isNavigationRequest())fake.requests.navigations+=1;else fake.requests.index+=1;
   if(await gate(route))return;
   // Like Vite's production index.html: the entry script has a content hash that changes with every new build.
   const html=await server.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title><script type="module" crossorigin src="/assets/index-'+fake.build+'.js"></script></head><body><div id="root"></div><script type="module" src="/tests/integration/upgrade-progress-app-entry.tsx"></script></body></html>');
   await route.fulfill({status:200,contentType:'text/html',body:html});
  });
  await context.route('**/assets/index-*.js',async route=>{if(await gate(route))return;await route.fulfill({status:200,contentType:'text/javascript',body:'export {};'});});
  await context.route('**/api/upgrade',async route=>{
   fake.requests.upgrade+=1;
   if(await gate(route))return;
   if(fake.apiStatus)return route.fulfill({status:fake.apiStatus,contentType:'application/json',body:JSON.stringify({error:{code:fake.apiStatus===429?'rate_limited':'failed',message:'HTTP '+fake.apiStatus,retryable:fake.apiStatus===429}})});
   return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(status())});
  });
  await context.route('**/api/health',async route=>{
   fake.requests.health+=1;
   if(await gate(route))return;
   return route.fulfill({status:200,contentType:'application/json',body:'{"status":"ok"}'});
  });
  page=await context.newPage();
  await page.goto(base+'/');
  await page.waitForFunction(()=>document.title.startsWith('loaded'));
 }
 const overlay=()=>page.locator('dialog.upgrade-overlay');
 const row=(name:UpgradeStep['name'])=>overlay().locator('li[data-step="'+name+'"]');
 const rowState=(name:UpgradeStep['name'],state:string,timeout=6000)=>page.waitForSelector('dialog.upgrade-overlay li[data-step="'+name+'"][data-state="'+state+'"]',{timeout});
 const seen=async()=>new Set(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('test:seen')??'[]') as string[]));
 const loads=()=>page.evaluate(()=>Number(sessionStorage.getItem('test:documents')??'0')).catch(()=>-1);
 const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

 it('follows an upgrade approved in Discord through drain, a rate-limit burst and the restart, then reloads once',async()=>{
  reset();
  await open();
  expect(await overlay().count()).toBe(0);
  // Approved in Discord: the drain runs inside Control while the proposal is 'approved'.
  begin('approved');step('drain','running','실행 중인 작업 확인 중…');
  await overlay().waitFor({state:'visible',timeout:15_000});
  expect(await overlay().locator('h2').innerText()).toContain('실행 중인 작업 정리');
  await rowState('drain','active');
  // The drain's own progress replaces its running entry; the overlay shows it.
  await pause(1500);step('drain','running','실행 중인 작업 1개 정리 중…');
  await row('drain').getByText('실행 중인 작업 1개 정리 중…').waitFor({timeout:6000});
  expect(await row('drain').innerText()).not.toMatch(/예상 1초/);
  // Control's request limit answers 429 for a few seconds (what froze 7a072782): the overlay keeps asking.
  fake.apiStatus=429;
  const asked=fake.requests.upgrade;
  await overlay().getByText(/진행 상황을 새로 받지 못했습니다\(요청 한도 초과/).waitFor({timeout:4000});
  await pause(3000);
  // About every 1.5 s, also while every answer is a 429; no error alert, the steps stay visible.
  expect(fake.requests.upgrade-asked).toBeGreaterThanOrEqual(2);
  expect(fake.requests.upgrade-asked).toBeLessThanOrEqual(6);
  expect(await overlay().locator('[role="alert"]').count()).toBe(0);
  await rowState('drain','active');
  fake.apiStatus=null;
  step('drain','ok','작업 1개 저장됨');fake.item!.state='running';
  await rowState('drain','done');
  step('recheck','ok');step('backup','running');
  await rowState('backup','active');
  step('backup','ok');
  await rowState('backup','done');
  // The runner stops Control and records 'stop' while nobody can ask.
  fake.mode='down';step('stop','ok');
  await page.getByText(/AgentOS 다시 시작 중… \d+초/).waitFor({timeout:8000});
  await pause(3000);
  step('apply','ok');step('verify','ok');step('build','ok');
  // The proxy in front answers before Control does.
  fake.mode='gateway';
  await pause(2000);
  expect(await overlay().locator('h2').innerText()).toMatch(/다시 시작 중/);
  // Back as the new build, the upgrade finished.
  step('start','ok');step('health','ok');fake.item!.state='succeeded';fake.item!.result={message:'새 버전으로 바꾸고 다시 시작해 정상임을 확인했습니다.',backup:null};
  fake.build='BBBB';fake.mode='up';
  await expect.poll(loads,{timeout:20_000,interval:250}).toBe(2);
  await page.waitForLoadState('load');
  const shown=await seen();
  for(const name of ['drain','recheck','backup','stop','apply','verify','build','start','health'])expect(shown,name).toContain(name+':done');
  expect(shown).toContain('drain:active');expect(shown).toContain('backup:active');
  expect([...shown].some(text=>text.startsWith('title:업데이트 완료'))).toBe(true);
  // The reloaded page is the new version, knows the upgrade is over and shows nothing; and it reloaded exactly once.
  await pause(2500);
  expect(await overlay().count()).toBe(0);
  expect(await loads()).toBe(2);
  expect(fake.requests.navigations).toBe(2);
  expect(await page.evaluate(()=>sessionStorage.getItem('agentos:upgrade-progress'))).toBeNull();
 },90_000);

 it('in a tab opened during the drain: shows the drain at once, and reloads on the new build even when the API keeps refusing after the restart',async()=>{
  reset();
  const decided=Date.now()-20_000;
  begin('approved',decided);step('drain','running','실행 중인 작업 1개 정리 중…',decided+5_000);
  await open();
  await overlay().waitFor({state:'visible',timeout:6000});
  await rowState('drain','active');
  const text=await row('drain').innerText();
  // Elapsed counts from the decision (about 20 s), not from the latest progress note; the estimate is not the 1 s of an empty drain.
  expect(Number(/(\d+)초 경과/.exec(text)?.[1])).toBeGreaterThanOrEqual(18);
  expect(text).toMatch(/예상 (\d{2}초|\d+분)/);
  step('drain','ok','작업 1개 저장됨');fake.item!.state='running';step('recheck','ok');step('backup','ok');
  await rowState('backup','done');
  fake.mode='down';step('stop','ok');
  await page.getByText(/AgentOS 다시 시작 중/).waitFor({timeout:8000});
  // Back with a new build, but the upgrade API refuses (here: the session was not accepted). The new asset hash is enough.
  step('apply','ok');step('verify','ok');step('build','ok');step('start','ok');step('health','ok');fake.item!.state='succeeded';
  fake.apiStatus=401;fake.build='CCCC';fake.mode='up';
  await expect.poll(loads,{timeout:20_000,interval:250}).toBe(2);
  await pause(1500);
  expect(await overlay().count()).toBe(0);
  expect(fake.requests.index).toBeGreaterThan(0);
 },60_000);

 it('after a rollback shows the reason and the failed step, does not reload, and closes',async()=>{
  reset();
  begin('running',Date.now()-50_000);step('drain','ok','정리할 작업 없음',Date.now()-49_000);step('recheck','ok','',Date.now()-48_000);step('backup','ok','',Date.now()-10_000);
  await open();
  await rowState('backup','done');
  fake.mode='down';step('stop','ok');
  await page.getByText(/AgentOS 다시 시작 중/).waitFor({timeout:8000});
  step('apply','ok');step('verify','failed','src/a.ts(3,1): error TS2322: Type string is not assignable to number');step('rollback','ok');
  fake.item!.state='rolled_back';fake.item!.result={message:'새 버전이 확인을 통과하지 못해 이전 버전으로 되돌렸습니다: 타입 검사 실패',backup:null};
  fake.mode='up';
  await page.getByText('업데이트에 실패해 이전 버전으로 복구했습니다').waitFor({timeout:10_000});
  const text=await overlay().innerText();
  expect(text).toContain('타입 검사 실패');expect(text).toContain('TS2322');expect(text).toMatch(/실패한 단계:\s*타입 검사/);
  await pause(5000);
  expect(await loads()).toBe(1);
  expect(await overlay().getByRole('button',{name:'새로고침'}).count()).toBe(1);
  await overlay().getByRole('button',{name:'닫기'}).click();
  expect(await overlay().count()).toBe(0);
 },60_000);

 it('offers a reload with the last known state when nothing new was heard for over 3 minutes',async()=>{
  reset();
  const decided=Date.now()-300_000;
  begin('running',decided);step('drain','ok','정리할 작업 없음',decided+1000);step('recheck','ok','',decided+2000);step('backup','running','',decided+3000);
  await open();
  await overlay().waitFor({state:'visible',timeout:6000});
  const warning=overlay().locator('[role="alert"]');
  await warning.waitFor({timeout:6000});
  expect(await warning.innerText()).toMatch(/3분 넘게/);
  expect(await warning.innerText()).toContain('백업');
  // Still asking meanwhile.
  const before=fake.requests.upgrade;
  await pause(3200);
  expect(fake.requests.upgrade-before).toBeGreaterThanOrEqual(1);
  await overlay().getByRole('button',{name:'새로고침'}).click();
  await expect.poll(loads,{timeout:8000}).toBe(2);
 },40_000);
});
