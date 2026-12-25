import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {modelPlanDetail,planDetail,remoteAgentsFixture} from './remote-agents-ui-fixtures.ts';

/*
 * 에이전트 window (external-agents.tsx → remote-agents.tsx) in a real browser at 420 and 760 px: the server cards, an agent proposal waiting for
 * approval, the install wizard, a plan preview, the conversation window and the legacy fold must not scroll sideways or overflow their boxes.
 * Uses the window audit harness; agent-migration.tsx (written by another change) is stubbed when it does not exist yet.
 * Screenshots: /tmp/agentos-remote-agents-ui/<width>-<step>.png.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-remote-agents-ui';
const iso=(minutes:number)=>new Date(Date.UTC(2026,11,13,9,0)-minutes*60_000).toISOString();
const legacy=[{id:'eeeeeeee-1111-4111-8111-111111111111',name:'옛 원격 OpenClaw',type:'openclaw',endpoint:'wss://claw.example.com/',allowInsecureLan:false,credentialConfigured:true,enabled:true,level:'external',managedRuntime:null,health:'ready',checkedAt:iso(60),error:null,capabilities:{sessions:true,history:true,message:true,create:true},monitor:{status:'ok'}}];
function reply(pathname:string,query:URLSearchParams,method:string):unknown{
 if(pathname==='/api/remote-agents')return remoteAgentsFixture;
 if(pathname.startsWith('/api/remote-agents/plans/'))return planDetail;
 if(pathname==='/api/external-agents')return {items:legacy};
 if(pathname==='/api/external-agents/proposals')return {pending:[],recent:[]};
 return answer(method,pathname,query)?.body;
}

let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('remote agents window at narrow widths',()=>{
 let base='';
 beforeAll(async()=>{
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-remote-agents-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},
   plugins:[{name:'stub-agent-migration',enforce:'pre',async resolveId(source,importer){if(source!=='./agent-migration.tsx')return null;const real=await this.resolve(source,importer,{skipSelf:true});return real??'\0stub-agent-migration';},load(id){return id==='\0stub-agent-migration'?'export function AgentMigrationPanel(){return null;}':null;}}],
   optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');await mkdir(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{await chrome?.close();await server?.close();});
 async function open(width:number,errors:string[]):Promise<Page>{
  const page=await chrome!.newPage({viewport:{width:1680,height:1000},locale:'ko-KR',timezoneId:'Asia/Seoul'});
  page.on('pageerror',error=>errors.push(error.message.split('\n')[0]!));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const body=request.method()==='GET'?reply(url.pathname,url.searchParams,'GET'):url.pathname==='/api/remote-agents/plans'?((request.postDataJSON() as {action?:string}|null)?.action==='model'?modelPlanDetail:planDetail):undefined;
   return body===undefined?route.fulfill({status:404,contentType:'application/json',body:'{"error":{"code":"unmocked","message":"없음"}}'}):route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto(base+'/audit.html?path='+encodeURIComponent('/external-agents')+'&width='+width+'&height=860');
  await page.waitForSelector('#audit-content .remote-host',{timeout:30_000});
  return page;
 }
 /** Elements wider than the window content or sticking out of it (sideways scroll). */
 const overflow=(page:Page)=>page.evaluate(()=>{
  const content=document.getElementById('audit-content')!,box=content.getBoundingClientRect(),found:string[]=[];
  if(content.scrollWidth>content.clientWidth+1)found.push('content scrolls sideways: '+content.scrollWidth+' > '+content.clientWidth);
  for(const element of content.querySelectorAll('.remote-agents *')){
   const rect=element.getBoundingClientRect();if(!rect.width||getComputedStyle(element).position==='fixed')continue;
   if(element.closest('pre,.remote-log,.remote-script'))continue;
   if(rect.right>box.right+1)found.push(element.tagName.toLowerCase()+'.'+[...element.classList].join('.')+' "'+(element.textContent??'').trim().slice(0,30)+'" right '+Math.round(rect.right)+' > '+Math.round(box.right));
  }
  return found.slice(0,10);
 });
 for(const width of [420,760])it('has no sideways overflow at '+width+'px',async()=>{
  const errors:string[]=[],page=await open(width,errors);
  await page.waitForTimeout(800);
  await page.evaluate(()=>{for(const node of document.querySelectorAll('#audit-content details'))node.setAttribute('open','');});
  await page.waitForTimeout(300);
  await page.screenshot({path:shots+'/'+width+'-cards.png',fullPage:true});
  expect(await overflow(page)).toEqual([]);
  await page.getByRole('button',{name:'명령 보내기'}).first().click();
  await page.waitForSelector('.remote-chat');
  expect(await overflow(page)).toEqual([]);
  await page.getByRole('button',{name:'명령 확인'}).click();
  await page.waitForSelector('.remote-plan-steps');
  await page.evaluate(()=>{for(const node of document.querySelectorAll('.remote-plan details'))node.setAttribute('open','');});
  await page.screenshot({path:shots+'/'+width+'-plan.png',fullPage:true});
  expect(await overflow(page)).toEqual([]);
  await page.getByRole('button',{name:'닫기'}).first().click();
  await page.getByRole('button',{name:'설치하기'}).click();
  await page.waitForSelector('.remote-wizard');
  await page.screenshot({path:shots+'/'+width+'-wizard.png',fullPage:true});
  expect(await overflow(page)).toEqual([]);
  expect(await page.getByRole('tab').allTextContents()).toEqual(['원격 에이전트','마이그레이션','SSH 연결']);
  // 모델 연결…: subscriptions and unsupported providers are listed disabled with the reason; the preview shows only the stdin placeholder.
  await page.getByRole('button',{name:'취소'}).click();
  await page.locator('.remote-agent[data-kind=hermes]').getByRole('button',{name:'모델 연결…'}).click();
  await page.waitForSelector('.remote-model');
  expect(await page.locator('.remote-model input[type=radio]:disabled').count()).toBe(2);
  await expect.poll(()=>page.locator('.remote-model-why').count()).toBe(2);
  await page.screenshot({path:shots+'/'+width+'-model.png',fullPage:true});
  expect(await overflow(page)).toEqual([]);
  await page.locator('.remote-model').getByRole('button',{name:'명령 미리보기'}).click();
  await page.waitForSelector('.remote-model-summary');
  await page.evaluate(()=>{for(const node of document.querySelectorAll('.remote-plan details'))node.setAttribute('open','');});
  expect(await page.locator('.remote-stdin').first().textContent()).toContain('<비밀값: OpenAI API 키');
  await page.screenshot({path:shots+'/'+width+'-model-plan.png',fullPage:true});
  expect(await overflow(page)).toEqual([]);
  expect(errors).toEqual([]);
  await page.close();
 },90_000);
});
