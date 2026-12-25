import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,neonStates,uuid} from './ui-window-audit-fixtures.ts';

/** The Neon plan card and the 계획 choice of the chat (neon-plan.tsx) in Chrome on the audit fixtures: every action, by keyboard too. */
const root=fileURLToPath(new URL('../..',import.meta.url)),base0='/api/native-agent/sessions/'+uuid(800)+'/neon';
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('Neon plans in the chat',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },180_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 type View={enabled:boolean;card:null|Record<string,unknown>&{id:string;revision:number}}&Record<string,unknown>;
 /** A small Control: it answers as the routes do. `old`: a Control without them. */
 async function open(first:unknown,options:{old?:boolean;width?:number}={}){
  let view=structuredClone(first) as View;
  const page=await browser.newPage({viewport:{width:1500,height:950},colorScheme:'light',locale:'ko-KR'}),sent:{method:string;path:string;body:Record<string,unknown>}[]=[];
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url()),path=url.pathname,method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(method!=='GET')sent.push({method,path,body:JSON.parse(request.postData()||'{}') as Record<string,unknown>});
   if(path.startsWith(base0)){
    if(options.old)return json({error:{code:'not_found',message:'없음'}},404);
    const body=sent.at(-1)?.body??{};
    if(method==='PUT'&&path===base0)view={...view,enabled:body.enabled===true};
    if(method==='POST'&&path===base0+'/plan')view={...view,card:{...neonStates.planning.card as NonNullable<View['card']>,goal:body.goal}};
    if(method==='PUT'&&path===base0+'/plan')view={...view,card:{...view.card!,plan:body.plan,revision:view.card!.revision+1}};
    if(path===base0+'/plan/run'){view={...view,card:null};return json({accepted:{runId:uuid(1),state:'queued',position:0},view},202);}
    if(path===base0+'/plan/discard')view={...view,card:null};
    return json(view);
   }
   if(method!=='GET')return json({error:{code:'conflict',message:'시험'}},409);
   const reply=answer('GET',path,url.searchParams);
   return json(reply?reply.body:{error:{code:'unmocked',message:'없음'}},reply?200:404);
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${options.width??1240}&height=860`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:60_000});
  const card=page.locator('.neon-card'),focused=()=>page.evaluate(()=>(document.activeElement?.textContent||document.activeElement?.getAttribute('aria-label')||'').trim());
  return {page,sent,card,focused,set:(next:unknown)=>{view=structuredClone(next) as View;}};
 }

 it('shows the order, edits by keyboard with the focus returned, and runs only when asked',async()=>{
  const {page,sent,card,focused}=await open(neonStates.ready);
  try{
   await card.waitFor();
   expect(await card.locator('.neon-stage').allInnerTexts()).toEqual(['1단계','2단계 · 2개를 함께 진행할 수 있음','3단계']);
   expect(await card.locator('.neon-after').allInnerTexts()).toEqual(['1번이 끝난 뒤','1번이 끝난 뒤','2·3번이 끝난 뒤']);
   await card.locator('.neon-node summary').first().focus();await page.keyboard.press('Enter');
   expect(await card.locator('.neon-node dl').first().isVisible()).toBe(true);
   expect(sent).toHaveLength(0);
   const edit=card.getByRole('button',{name:'수정',exact:true});
   await edit.focus();await page.keyboard.press('Enter');
   expect(await page.evaluate(()=>document.activeElement?.closest('.neon-edit-node')!==null)).toBe(true);
   // Escape leaves the editor without a change, back on 수정.
   await page.keyboard.press('Escape');await expect.poll(focused).toBe('수정');expect(sent).toHaveLength(0);
   await page.keyboard.press('Enter');
   const after=card.getByLabel('먼저 끝낼 단계').first();
   await after.fill('verify');await card.getByRole('button',{name:'저장'}).click();
   expect(await card.getByRole('alert').innerText()).toContain('순서가 서로 물려');expect(sent).toHaveLength(0);
   await after.fill('');await card.getByLabel('제목').first().fill('먼저 백업하기');
   await card.getByRole('button',{name:'4번 단계 빼기'}).click();await card.getByRole('button',{name:'저장'}).click();
   await expect.poll(focused).toBe('수정');
   expect(sent.at(-1)).toMatchObject({method:'PUT',path:base0+'/plan',body:{revision:0}});
   expect((sent.at(-1)!.body.plan as {nodes:unknown[]}).nodes).toHaveLength(3);
   expect(await card.innerText()).toContain('먼저 백업하기');
   await card.getByRole('button',{name:'실행',exact:true}).click();
   await expect.poll(()=>card.count()).toBe(0);
   expect(sent.at(-1)).toMatchObject({method:'POST',path:base0+'/plan/run',body:{revision:1}});
   await expect.poll(focused).toBe('에이전트에게 보낼 지시');
  }finally{await page.close();}
 },120_000);

 it('/neon <목표> makes a card in place of a side answer; it can be cancelled, and a draft cannot be run',async()=>{
  const {page,sent,card,set}=await open({...neonStates.ready,enabled:false,card:null});
  try{
   const box=page.getByLabel('에이전트에게 보낼 지시');
   expect(await card.count()).toBe(0);
   await box.fill('/neon 로그인 개편');await box.press('Enter');
   await card.waitFor();expect(await card.innerText()).toContain('로그인 개편');
   expect(sent.map(item=>item.path)).toEqual([base0+'/plan']);expect(await box.inputValue()).toBe('');
   // It is polled while the plan is made.
   set(neonStates.draft);await expect.poll(()=>card.getAttribute('data-state'),{timeout:15_000}).toBe('draft');
   expect(await card.getByRole('button',{name:'실행',exact:true}).count()).toBe(0);expect(await card.locator('a').count()).toBe(0);
   await card.getByRole('button',{name:'다시 요청'}).click();await expect.poll(()=>card.getAttribute('data-state')).toBe('planning');
   await card.getByRole('button',{name:'취소'}).click();await expect.poll(()=>card.count()).toBe(0);
   expect(sent.at(-1)).toMatchObject({path:base0+'/plan/discard'});
  }finally{await page.close();}
 },120_000);

 it('is off by default in the model picker, says what is sent, and marks the button once on; an older Control shows neither',async()=>{
  const {page,sent}=await open({...neonStates.ready,enabled:false,card:null});
  try{
   await page.locator('.chat-model-button').click();
   const choice=page.locator('.neon-choice');
   expect(await choice.getByRole('radio',{name:'현재 모델'}).isChecked()).toBe(true);
   await choice.locator('summary').click();expect(await choice.innerText()).toContain('보내지 않습니다');
   await choice.getByRole('radio',{name:'현재 모델'}).focus();await page.keyboard.press('ArrowRight');
   await expect.poll(()=>choice.getByRole('radio',{name:'Neon 오케스트레이터'}).isChecked()).toBe(true);
   expect(sent).toEqual([{method:'PUT',path:base0,body:{enabled:true}}]);
   await expect.poll(()=>page.locator('.chat-neon-mark').count()).toBe(1);
  }finally{await page.close();}
  const old=await open(null,{old:true});
  try{await old.page.locator('.chat-model-button').click();await old.page.locator('.chat-model-picker').waitFor();expect(await old.page.locator('.neon-choice,.neon-card').count()).toBe(0);}
  finally{await old.page.close();}
 },120_000);

 it('keeps a reader at the bottom while the card arrives late or the window is resized, and leaves one who scrolled up alone',async()=>{
  const {page,card,set}=await open({...neonStates.draft,card:null},{width:420});
  try{
   const log=page.getByRole('log'),below=()=>log.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight),toBottom=page.getByRole('button',{name:'새 활동 ↓'});
   const frames=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   const width=async(value:number)=>{await page.evaluate(next=>document.getElementById('audit-window')!.style.setProperty('--window-w',next+'px'),value);await page.waitForTimeout(250);await frames();};
   const box=page.getByLabel('에이전트에게 보낼 지시');
   const ask=async()=>{await box.fill('/neon 로그인 개편');await box.press('Enter');await card.waitFor();set(neonStates.draft);await expect.poll(()=>card.getAttribute('data-state'),{timeout:15_000}).toBe('draft');await frames();};
   await expect.poll(below).toBeLessThan(2);
   await ask();
   expect(await below()).toBeLessThan(2);expect(await toBottom.count()).toBe(0);
   // Resizing opens the side panel in a second step: the scroll event of the first step then meets the size of the second.
   for(const value of [420,760,1200,1600,1200,760,1200]){await width(value);expect(await below(),'at '+value).toBeLessThan(2);expect(await toBottom.count(),'at '+value).toBe(0);}
   // Scrolled up: neither a new width nor a card that comes or goes moves the reader to the bottom.
   await card.getByRole('button',{name:'버리기'}).click();await expect.poll(()=>card.count()).toBe(0);await frames();
   await width(420);await log.hover({position:{x:30,y:30}});await page.mouse.wheel(0,-150);await toBottom.waitFor();
   const top=await log.evaluate(el=>el.scrollTop);
   await ask();
   expect(Math.abs(await log.evaluate(el=>el.scrollTop)-top)).toBeLessThan(2);expect(await toBottom.count()).toBe(1);
   await width(1200);expect(await toBottom.count()).toBe(1);expect(await below()).toBeGreaterThan(50);
   await toBottom.click();await expect.poll(below).toBeLessThan(2);await expect.poll(()=>toBottom.count()).toBe(0);
  }finally{await page.close();}
 },120_000);
 it('takes a reader who scrolls up in the very frame the card arrives at their word',async()=>{
  const {page}=await open({...neonStates.draft,card:null},{width:420});
  try{
   const log=page.getByRole('log'),toBottom=page.getByRole('button',{name:'새 활동 ↓'});
   await expect.poll(()=>log.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)).toBeLessThan(2);
   const shrink=(by:number)=>log.evaluate((el,delta)=>{const below=document.createElement('div');below.style.cssText='flex:none;height:200px';el.parentElement!.after(below);el.scrollTop+=delta;return el.scrollTop;},by);
   const top=await shrink(-20);
   await toBottom.waitFor();expect(Math.abs(await log.evaluate(el=>el.scrollTop)-top)).toBeLessThan(2);
  }finally{await page.close();}
 },60_000);
});
