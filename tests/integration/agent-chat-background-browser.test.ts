import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,backgroundAnswer,uuid} from './ui-window-audit-fixtures.ts';

/** A conversation whose run ended while work it started still runs (agent-chat-background.tsx), in Chrome on the audit fixtures. */
const root=fileURLToPath(new URL('../..',import.meta.url)),first=uuid(800);
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('background work in the chat',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 /** `state.on`: whether the server still reports the work; `state.route` false: a Control without the new route. */
 async function open(state:{on:boolean;route?:boolean},height=820){
  const page=await browser.newPage({viewport:{width:1500,height:950},colorScheme:'light',locale:'ko-KR',timezoneId:'Asia/Seoul'}),reads={list:0,work:0,asked:true},posts:string[]=[];
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(request.method()!=='GET'){posts.push(url.pathname);return route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:{code:'conflict',message:'시험'}})});}
   if(url.pathname==='/api/native-agent/sessions'){reads.list++;if(url.searchParams.get('background')!=='1')reads.asked=false;}
   const work=url.pathname.endsWith('/background');if(work)reads.work++;
   const reply=work&&state.route===false?null:(state.on?backgroundAnswer('GET',url.pathname):null)??answer('GET',url.pathname,url.searchParams);
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=1240&height=${height}`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  return {page,reads,posts};
 }
 const row=(page:Page,title:string)=>page.locator('.chat-sidebar .chat-thread',{hasText:title}).first();
 const pills=async(page:Page)=>({header:await page.locator('.chat-main-title .chat-pill').getAttribute('data-tone'),answer:await page.locator('.chat-turn .chat-agent .chat-pill').last().getAttribute('data-tone')});

 it('row, header, answer, fold and chip say it still works; the composer is an idle one',async()=>{
  const {page,reads,posts}=await open({on:true});
  try{
   await page.locator('.chat-background li').first().waitFor();
   expect(await pills(page)).toEqual({header:'background',answer:'background'});
   expect(await page.locator('.chat-main-title .chat-pill').innerText()).toContain('백그라운드 작업 중');
   const label='백그라운드 작업 중 · 터미널 2개 · 하위 에이전트 1개 · 작업 1개',item=row(page,'2026.12 릴리스');
   expect(await item.getAttribute('title')).toContain(label);
   // The row with sub-agents says it as text (its dot's place is the chevron); the other as the dot's label.
   expect(await item.locator('.chat-row-lead').textContent()).toBe(label);
   const failed=row(page,'라이브러리 창 디자인 점검');
   expect(await failed.locator('.chat-state-dot').getAttribute('aria-label')).toBe('백그라운드 작업 중 · 터미널 1개');
   expect(await failed.getAttribute('title')).toContain('마지막 실행 실패');
   const line=page.locator('.chat-background');
   expect(await line.innerText()).toMatch(/small-b4-rounds[\s\S]*시간[\s\S]*hc attach t2s/);
   expect(await line.getByRole('button',{name:'통합 테스트 결과 분석 열기'}).count()).toBe(1);
   expect(await page.locator('.chat-run-history > summary').last().innerText()).toContain('백그라운드 작업 중');
   expect(await page.locator('.chat-background-chip b').innerText()).toBe('4');
   // Nobody types, nothing to cancel, the answer is there and a message goes out as a normal one.
   expect(await page.locator('.chat-typing').count()).toBe(0);
   expect(await page.locator('.chat-turn .chat-agent').last().getByRole('button',{name:'취소',exact:true}).count()).toBe(0);
   expect(await page.locator('.chat-say').last().isVisible()).toBe(true);
   const box=page.getByLabel('에이전트에게 보낼 지시');expect(await box.getAttribute('placeholder')).toBe('이어서 지시하기');
   await box.fill('계속해 줘');expect(await page.locator('.chat-send').getAttribute('aria-label')).toBe('보내기');expect(await page.locator('.chat-send-alt').count()).toBe(0);
   await box.press('Enter');await expect.poll(()=>posts).toContain('/api/native-agent/sessions/'+first+'/messages');
   // The open conversation's work is read at the live rate, and the list always asks for the field.
   const before={...reads};await page.waitForTimeout(6800);
   expect(reads.list-before.list).toBeGreaterThanOrEqual(2);expect(reads.work-before.work).toBeGreaterThanOrEqual(2);expect(reads.asked).toBe(true);
  }finally{await page.close();}
 },60_000);
 it('turns to the real state of the last run when the work ends: done, and failed stays failed',async()=>{
  const state={on:true},{page}=await open(state);
  try{
   await page.locator('.chat-background').waitFor();state.on=false;
   await page.locator('.chat-background').waitFor({state:'detached',timeout:10_000});
   expect(await pills(page)).toEqual({header:'ok',answer:'ok'});expect(await page.locator('.chat-background-chip').count()).toBe(0);
   state.on=true;await row(page,'라이브러리 창 디자인 점검').click();await page.locator('.chat-background').waitFor({timeout:15_000});
   expect(await pills(page)).toEqual({header:'background',answer:'background'});expect(await page.locator('.chat-failure').count()).toBe(1);
   state.on=false;await page.locator('.chat-background').waitFor({state:'detached',timeout:10_000});
   expect(await pills(page)).toEqual({header:'bad',answer:'bad'});
  }finally{await page.close();}
 },60_000);
 it('keeps a reader at the bottom there when the work appears later, and leaves one who scrolled up alone',async()=>{
  const state={on:false},{page}=await open(state,420);// low enough that the conversation scrolls
  try{
   const log=page.getByRole('log'),below=()=>log.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight),toBottom=page.getByRole('button',{name:'새 활동 ↓'});
   expect(await log.evaluate(el=>el.scrollHeight-el.clientHeight)).toBeGreaterThan(200);
   await expect.poll(below).toBeLessThan(2);
   state.on=true;await page.locator('.chat-background li').first().waitFor({timeout:15_000});
   await expect.poll(below).toBeLessThan(2);
   expect(await toBottom.count()).toBe(0);
   state.on=false;await page.locator('.chat-background').waitFor({state:'detached',timeout:15_000});
   await log.hover({position:{x:30,y:30}});await page.mouse.wheel(0,-400);await toBottom.waitFor();
   const top=await log.evaluate(el=>el.scrollTop);
   state.on=true;await page.locator('.chat-background li').first().waitFor({timeout:15_000});
   expect(Math.abs(await log.evaluate(el=>el.scrollTop)-top)).toBeLessThan(2);
  }finally{await page.close();}
 },60_000);
 it('still says so, by count, when the named list cannot be read',async()=>{
  const {page,reads}=await open({on:true,route:false});
  try{
   await page.locator('.chat-background').waitFor();expect(await page.locator('.chat-background').innerText()).toContain('터미널 2개');
   const asked=reads.work;await page.waitForTimeout(4000);expect(reads.work).toBe(asked);
  }finally{await page.close();}
 },60_000);
});
