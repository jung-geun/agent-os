import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeStatus,UpgradeStep} from '@agent-os/contracts/upgrade';

/*
 * The upgrade progress overlay in a real browser, against a scripted API: an upgrade that Control cannot report on while it
 * restarts (requests fail), a reload during that restart, the page reloading itself once the new version answers, and an upgrade
 * that rolled back (no automatic reload).
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);

type Scenario='idle'|'running'|'down'|'succeeded'|'rolled_back';
const id='3a16b431-6d6a-41cf-8e3f-ff53f5697c40';
const step=(name:UpgradeStep['name'],state:UpgradeStep['state'],at:number,detail=''):UpgradeStep=>({name,state,detail,at:new Date(at).toISOString()});
function proposal(state:UpgradeProposal['state'],start:number,steps:UpgradeStep[],result:UpgradeProposal['result']=null):UpgradeProposal{
 return {id,proposer:'owner',summary:'채팅 입력창 개선',createdAt:new Date(start-60_000).toISOString(),expiresAt:new Date(start+3_600_000).toISOString(),decidedAt:new Date(start).toISOString(),files:[],totalBytes:0,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps,result};
}

describe.skipIf(chrome===null)('upgrade progress overlay in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,page:Page,base:string;
 let scenario:Scenario='idle',start=Date.now();
 const requests={upgrade:0,health:0,document:0};
 const status=():UpgradeStatus=>{
  const now=Date.now();
  if(scenario==='running'||scenario==='down')return {busy:true,candidate:null,items:[proposal('running',start,[step('recheck','ok',start+1000),step('backup','ok',start+37_000),step('stop','ok',start+42_000),step('apply','running',start+42_000)])]};
  if(scenario==='succeeded')return {busy:false,candidate:null,items:[proposal('succeeded',start,[step('recheck','ok',start+1000),step('backup','ok',start+37_000),step('stop','ok',start+42_000),step('apply','ok',start+43_000),step('verify','ok',start+47_000),step('build','ok',start+48_000),step('start','ok',start+54_000),step('health','ok',Math.min(now,start+56_000))],{message:'새 버전으로 바꾸고 다시 시작해 정상임을 확인했습니다.',backup:null})]};
  if(scenario==='rolled_back')return {busy:false,candidate:null,items:[proposal('rolled_back',start,[step('recheck','ok',start+1000),step('backup','ok',start+37_000),step('stop','ok',start+42_000),step('apply','ok',start+43_000),step('verify','failed',start+47_000,'src/a.ts(3,1): error TS2322: Type string is not assignable to number'),step('rollback','ok',start+70_000)],{message:'새 버전이 확인을 통과하지 못해 이전 버전으로 되돌렸습니다: 타입 검사 실패',backup:null})]};
  return {busy:false,candidate:null,items:[]};
 };
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'upgrade-progress-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    requests.document+=1;
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body><div id="root"></div><script type="module" src="/tests/integration/upgrade-progress-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
  page=await browser.newPage({viewport:{width:1000,height:900}});
  await page.route('**/api/upgrade',async route=>{
   requests.upgrade+=1;
   if(scenario==='down')return route.abort('connectionrefused');
   return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(status())});
  });
  await page.route('**/api/health',async route=>{
   requests.health+=1;
   if(scenario==='down')return route.abort('connectionrefused');
   return route.fulfill({status:200,contentType:'application/json',body:'{"status":"ok"}'});
  });
 },60_000);
 afterAll(async()=>{await page?.close();await server?.close();});
 const poke=()=>page.evaluate(()=>(window as unknown as {__client:{invalidateQueries:(filter:object)=>Promise<void>}}).__client.invalidateQueries({queryKey:['upgrade']}));
 const overlay=()=>page.locator('dialog.upgrade-overlay');

 it('shows nothing when no upgrade is running',async()=>{
  await page.goto(base+'/');
  await page.waitForResponse('**/api/upgrade');
  await page.waitForTimeout(200);
  expect(await overlay().count()).toBe(0);
 });

 it('blocks the page with live steps for an upgrade started elsewhere',async()=>{
  start=Date.now()-45_000;scenario='running';
  await poke();
  await overlay().waitFor({state:'visible',timeout:5000});
  const text=await overlay().innerText();
  expect(text).toContain('AgentOS 업데이트 중');expect(text).toContain('파일 적용');expect(text).toContain('경과');expect(text).toContain('남은 시간');
  expect(await overlay().evaluate(node=>(node as HTMLDialogElement).open&&node.matches(':modal'))).toBe(true);
  expect(await overlay().locator('li[data-state="done"]').count()).toBe(3);
  expect(await overlay().locator('li[data-state="active"]').count()).toBe(1);
  expect(await overlay().locator('[role="progressbar"]').getAttribute('aria-valuenow')).not.toBeNull();
  expect(await page.evaluate(()=>window.sessionStorage.getItem('agentos:upgrade-progress'))).toContain(id);
  // Escape does not dismiss it.
  await page.keyboard.press('Escape');expect(await overlay().count()).toBe(1);
 });

 it('polls only the health endpoint while Control is down, with a running restart counter, and survives a reload',async()=>{
  scenario='down';
  await poke();
  await page.getByText(/AgentOS 다시 시작 중… \d+초/).waitFor({timeout:5000});
  const before={...requests};
  await page.waitForTimeout(4200);
  expect(requests.health-before.health).toBeGreaterThanOrEqual(2);
  expect(requests.health-before.health).toBeLessThanOrEqual(4);
  expect(requests.upgrade-before.upgrade).toBeLessThanOrEqual(1);
  const first=await page.getByText(/AgentOS 다시 시작 중… \d+초/).innerText();
  await page.waitForTimeout(1200);
  expect(await page.getByText(/AgentOS 다시 시작 중… \d+초/).innerText()).not.toBe(first);
  expect(await overlay().locator('li[data-state="active"]').count()).toBe(1);
  // No error banner or alert text for the dropped connection.
  expect(await page.locator('[role="alert"]').count()).toBe(0);
  const documents=requests.document;
  await page.reload();
  await page.getByText(/AgentOS 다시 시작 중… \d+초/).waitFor({timeout:5000});
  expect(requests.document).toBe(documents+1);
  expect(await overlay().locator('li').count()).toBeGreaterThanOrEqual(8);
 },30_000);

 it('shows the total time and reloads the page once the new version answers',async()=>{
  scenario='succeeded';
  const documents=requests.document;
  await page.getByText(/업데이트 완료 · 총 \d+/).waitFor({timeout:8000});
  expect(await overlay().innerText()).toMatch(/\d초 뒤 자동으로 새로고침합니다/);
  expect(await overlay().getByRole('button',{name:'지금 새로고침'}).count()).toBe(1);
  expect(await page.evaluate(()=>window.sessionStorage.getItem('agentos:upgrade-progress'))).toBeNull();
  await page.waitForLoadState('load');
  await expect.poll(()=>requests.document,{timeout:8000}).toBe(documents+1);
  await page.waitForTimeout(800);
  // The reloaded page knows the upgrade is over and shows nothing.
  expect(await overlay().count()).toBe(0);
 },30_000);

 it('does not reload after a rollback and lets the owner read the failing step and close',async()=>{
  scenario='running';start=Date.now()-60_000;
  await poke();
  await overlay().waitFor({state:'visible',timeout:5000});
  scenario='rolled_back';
  const documents=requests.document;
  await page.getByText('업데이트에 실패해 이전 버전으로 복구했습니다').waitFor({timeout:8000});
  const text=await overlay().innerText();
  expect(text).toContain('타입 검사');expect(text).toContain('TS2322');expect(text).toContain('타입 검사 실패');
  await page.waitForTimeout(4500);
  expect(requests.document).toBe(documents);
  expect(await overlay().getByRole('button',{name:'새로고침'}).count()).toBe(1);
  await overlay().getByRole('button',{name:'닫기'}).click();
  expect(await overlay().count()).toBe(0);
 },30_000);
});
