import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {mkdirSync} from 'node:fs';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * The chat's session list rows (agent-chat.tsx SessionRow, agent-chat.css "Session list") in Chrome, on the audit fixtures with a few
 * more traits: the left slot holds the chevron that folds the sub-agents (or the state dot), the symbols stand in one column at the
 * right end of every row, ⋯ takes their place on hover or focus (never a button beside the row), and the sub-agents read "⧉ N".
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-sidebar-rows';
mkdirSync(shots,{recursive:true});
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

/** The fixture list plus a second running sub-agent of the first conversation, full access on #release-planning, a pinned row and two more rows. */
function sessions(body:unknown){
 const items=(body as {items:Record<string,unknown>[]}).items.map(item=>({...item}));
 const main=items[0]!,sub=items.find(item=>item.parentSessionId===main.id&&item.lastState==='running')!;
 items[1]!.permissionMode='full';
 items.push({...sub,id:'00000000-0000-4000-8000-000000000899',title:'릴리스 노트 링크 검사',createdAt:new Date(Date.parse(String(sub.createdAt))+60_000).toISOString()});
 items.push({...items[2]!,id:'00000000-0000-4000-8000-000000000898',title:'짧음',lastState:'running',connectionId:null,model:null});
 items.push({...items[2]!,id:'00000000-0000-4000-8000-000000000897',title:'아주 긴 제목이 사이드바 폭을 넘어도 기호는 오른쪽 끝 같은 자리에 있어야 합니다 — 말줄임으로 잘립니다',lastState:'succeeded',connectionId:null,model:null,traits:['automation']});
 items[2]!.pinnedAt=new Date(Date.UTC(2026,11,1)).toISOString();
 return {items};
}

describe.skipIf(chrome===null)('session list rows',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,scheme:'light'|'dark',mobile=false,short=false):Promise<Page>{
  const page=await browser.newPage(mobile
   ?{viewport:{width,height:short?420:844},...(short?{reducedMotion:'reduce' as const}:{}),deviceScaleFactor:2,isMobile:true,hasTouch:true,colorScheme:scheme,locale:'ko-KR',timezoneId:'Asia/Seoul'}
   :{viewport:{width:1680,height:1000},deviceScaleFactor:2,colorScheme:scheme,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="ko"><head><meta charset="utf-8">${short?'<meta name="viewport" content="width=device-width, initial-scale=1">':''}</head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>`}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   const body=reply&&url.pathname==='/api/native-agent/sessions'&&!url.searchParams.has('archived')?sessions(reply.body):reply?.body;
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820${mobile?'&mobile=1':''}`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  if(!mobile){await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-w',value+'px'),width);await page.waitForTimeout(100);}
  // A narrow window (and the mobile shell) shows the list as a sheet over the conversation, behind ☰.
  const toggle=page.locator('.chat-list-toggle:visible');
  if(await toggle.count())await toggle.first().click();
  await page.locator('.chat-sidebar .chat-row').first().waitFor({state:'visible'});
  await page.locator('.chat-sidebar .chat-row').nth(5).waitFor();
  await page.waitForTimeout(250);
  return page;
 }

 type Box={left:number;right:number;top:number;bottom:number};
 /** Every row: its box, its title's, its symbols' (and the kind symbol's), the left slot's content, ⋯ and how visible each is. */
 const measure=(page:Page)=>page.locator('.chat-sidebar .chat-row').evaluateAll(rows=>rows.map(row=>{
  const box=(node:Element|null)=>{if(!node)return null;const rect=node.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom};};
  const symbols=row.querySelector('.chat-row-symbols')!,summary=row.querySelector('.session-menu>summary');
  return {sub:row.getAttribute('data-sub')==='true',title:row.querySelector('.chat-thread-title')!.textContent,row:box(row)!,titleBox:box(row.querySelector('.chat-thread-title'))!,
   symbols:box(symbols)!,kind:box(row.querySelector('.chat-kind'))!,lead:box(row.querySelector('.chat-fold,.chat-state-dot')),
   symbolsOpacity:Number(getComputedStyle(symbols).opacity),summary:box(summary),summaryOpacity:summary?Number(getComputedStyle(summary).opacity):null,
   outside:[...row.querySelectorAll('*')].filter(node=>{const rect=node.getBoundingClientRect(),own=row.getBoundingClientRect();return rect.width>0&&node.closest('.session-menu>ul')===null&&(rect.left<own.left-0.5||rect.right>own.right+0.5);}).map(node=>node.className.toString()||node.tagName)};
 }));
 const near=(a:number,b:number,tolerance=0.75)=>Math.abs(a-b)<=tolerance;
 const settle=(page:Page)=>page.waitForTimeout(220);

 for(const scheme of ['light','dark'] as const)for(const width of [1200,420])it(`symbols at the right end of every row, ⋯ in their place on hover and focus, the chevron folds (${scheme}, ${width}px)`,async()=>{
  const page=await open(width,scheme);
  expect(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))).toBe(scheme);
  const sidebar=page.locator('.chat-sidebar');
  // Away from the list: no ⋯ anywhere, every symbol shown.
  await page.mouse.move(2,2);await settle(page);
  const rows=await measure(page);
  expect(rows.length).toBe(7);
  const mains=rows.filter(row=>!row.sub),subs=rows.filter(row=>row.sub);
  expect(subs.map(row=>row.title)).toEqual(['통합 테스트 결과 분석','릴리스 노트 링크 검사']);
  // One right edge for the symbols (and so for the kind symbol) on every row, main or sub, whatever the title: the row's right end.
  for(const row of rows){
   expect(near(row.symbols.right,rows[0]!.symbols.right),row.title!).toBe(true);
   expect(near(row.kind.right,rows[0]!.kind.right),row.title!).toBe(true);
   expect(row.row.right-row.symbols.right,row.title!).toBeLessThanOrEqual(10);
   expect(row.titleBox.right,row.title!).toBeLessThanOrEqual(row.symbols.left+0.5);
   expect(row.summaryOpacity??0).toBe(0);
   expect(row.symbolsOpacity).toBe(1);
   expect(row.outside,row.title!).toEqual([]);
  }
  // Titles start at one x on the main rows: the left slot is a fixed column (chevron or dot or empty).
  for(const row of mains)expect(near(row.titleBox.left,mains[0]!.titleBox.left),row.title!).toBe(true);
  // The chevron and the state dots share the left slot, left of the title.
  const leads=rows.filter(row=>!row.sub&&row.lead);
  expect(leads.length).toBeGreaterThanOrEqual(3);
  for(const row of leads){expect(near((row.lead!.left+row.lead!.right)/2,(leads[0]!.lead!.left+leads[0]!.lead!.right)/2,1),row.title!).toBe(true);expect(row.lead!.right).toBeLessThanOrEqual(row.titleBox.left);}
  // "⧉ 2": the sub-agent symbol and the number of the running ones, in the symbols; no big count button left.
  const count=sidebar.locator('.chat-row-symbols .chat-subagents');
  expect(await count.count()).toBe(1);
  expect((await count.innerText()).trim()).toBe('2');
  expect(await count.locator('svg.chat-subagents-icon').count()).toBe(1);
  expect(await count.getAttribute('aria-label')).toBe('실행 중인 하위 에이전트 2개');
  // Full access and the question mark are symbols of their rows, in the same group.
  expect(await sidebar.locator('.chat-row-symbols .chat-full-access').count()).toBe(1);
  expect(await sidebar.locator('.chat-row-symbols .chat-thread-ask').count()).toBe(2);
  // 📌 too: it does not push the pinned row's title to the right.
  expect(await sidebar.locator('.chat-row-symbols .chat-thread-pin').count()).toBe(1);
  expect(await sidebar.locator('.chat-thread>.chat-thread-pin').count()).toBe(0);
  await page.screenshot({path:`${shots}/${scheme}-${width}.png`,clip:(await sidebar.boundingBox())!});

  // Hover a row: its symbols fade out and ⋯ shows in their place, inside the row; other rows keep their symbols.
  const second=sidebar.locator('.chat-row:not([data-sub])').nth(1);
  await second.locator('.chat-thread-title').hover();await settle(page);
  let now=await measure(page);
  const hovered=now.filter(row=>!row.sub)[1]!;
  expect(hovered.symbolsOpacity).toBe(0);
  expect(hovered.summaryOpacity).toBe(1);
  expect(hovered.summary!.left).toBeGreaterThanOrEqual(hovered.row.left);
  expect(hovered.summary!.right).toBeLessThanOrEqual(hovered.row.right+0.5);
  expect(near(hovered.summary!.right,hovered.symbols.right,6)).toBe(true);
  expect(hovered.outside).toEqual([]);
  for(const row of now.filter(item=>item!==hovered))expect(row.summaryOpacity??0,row.title!).toBe(0);
  await page.screenshot({path:`${shots}/${scheme}-${width}-hover.png`,clip:(await sidebar.boundingBox())!});
  // ⋯ opens the row menu (pin, archive, share, delete) under the row.
  await second.locator('.session-menu>summary').click();
  const menu=second.getByRole('menu',{name:'대화 관리'});
  await menu.waitFor();
  expect(await menu.getByRole('menuitem').allInnerTexts()).toEqual(['세션 ID 복사','맨 위에 고정','보관함으로 옮기기','멤버에게 공유…','읽기 전용 공유 링크…','삭제…']);
  await page.screenshot({path:`${shots}/${scheme}-${width}-menu.png`,clip:(await sidebar.boundingBox())!});
  await second.locator('.session-menu>summary').click();
  await expect.poll(()=>menu.isVisible()).toBe(false);
  await page.mouse.move(2,2);

  // Keyboard focus on a row shows ⋯ too, and Tab reaches it.
  const third=sidebar.locator('.chat-row:not([data-sub])').nth(2);
  await third.locator('.chat-thread').focus();
  await expect.poll(async()=>{const row=(await measure(page)).filter(item=>!item.sub)[2];return [row?.summaryOpacity,row?.symbolsOpacity];},{timeout:5000}).toEqual([1,0]);
  now=await measure(page);
  const focused=now.filter(row=>!row.sub)[2]!;
  expect(focused.summaryOpacity).toBe(1);expect(focused.symbolsOpacity).toBe(0);
  await page.keyboard.press('Tab');
  expect(await page.evaluate(()=>document.activeElement?.matches('.session-menu>summary')??false)).toBe(true);
  await page.screenshot({path:`${shots}/${scheme}-${width}-focus.png`,clip:(await sidebar.boundingBox())!});

  // The chevron in the left slot folds and opens the sub-agents: click, Enter, Space, and ←/→ on the row.
  const first=sidebar.locator('.chat-row:not([data-sub])').first(),chevron=first.locator('.chat-fold'),list=sidebar.locator('.chat-subsessions');
  expect(await chevron.getAttribute('aria-expanded')).toBe('true');
  expect(await chevron.getAttribute('aria-controls')).toBe(await list.getAttribute('id'));
  await chevron.click();
  expect(await chevron.getAttribute('aria-expanded')).toBe('false');expect(await list.count()).toBe(0);
  await page.screenshot({path:`${shots}/${scheme}-${width}-folded.png`,clip:(await sidebar.boundingBox())!});
  await chevron.click();
  expect(await chevron.getAttribute('aria-expanded')).toBe('true');expect(await sidebar.locator('.chat-subsessions .chat-row').count()).toBe(2);
  await chevron.focus();await page.keyboard.press('Enter');
  expect(await chevron.getAttribute('aria-expanded')).toBe('false');
  await page.keyboard.press('Space');
  expect(await chevron.getAttribute('aria-expanded')).toBe('true');
  await first.locator('.chat-thread').focus();
  await page.keyboard.press('ArrowLeft');
  expect(await chevron.getAttribute('aria-expanded')).toBe('false');expect(await list.count()).toBe(0);
  await page.keyboard.press('ArrowRight');
  expect(await chevron.getAttribute('aria-expanded')).toBe('true');expect(await list.count()).toBe(1);
  await page.close();
 },90_000);

 it('tarsus-session-menu copies parent and child IDs without changing selection',async()=>{
  const page=await open(1200,'dark');
  try{
   await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{Reflect.set(window,'__copiedSessionId',text);}}}));
   const sidebar=page.locator('.chat-sidebar'),selected=sidebar.locator('.chat-thread[aria-current="true"]');
   const before=await selected.innerText();
   const main=sidebar.locator('.chat-row:not([data-sub])').nth(1),button=main.locator('.chat-thread');
   await button.click({button:'right'});
   await main.getByRole('menuitem',{name:'세션 ID 복사'}).click();
   await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'__copiedSessionId'))).toBe(uuid(801));
   await page.keyboard.press('Escape');
   expect(await button.evaluate(node=>node===document.activeElement)).toBe(true);
   const child=sidebar.locator('.chat-row[data-sub]').filter({hasText:'릴리스 노트 링크 검사'});
   await child.scrollIntoViewIfNeeded();
   await child.locator('.chat-thread').press('Shift+F10');
   const options=child.getByRole('menuitem');
   expect(await options.allInnerTexts()).toEqual(['세션 ID 복사']);
   await options.click();
   await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'__copiedSessionId'))).toBe('00000000-0000-4000-8000-000000000899');
   expect(await selected.innerText()).toBe(before);
  }finally{await page.close();}
 },90_000);

 it('a touch screen (no hover) keeps ⋯ shown after the symbols, none over another (mobile shell, 390px)',async()=>{
  const page=await open(390,'light',true);
  const rows=await measure(page),mains=rows.filter(row=>!row.sub);
  expect(rows.length-mains.length).toBe(2);
  for(const row of mains){
   expect(row.summaryOpacity,row.title!).toBe(1);
   expect(row.symbols.right,row.title!).toBeLessThanOrEqual(row.summary!.left+0.5);
  }
  // Sub-agent rows keep the same symbol column.
  for(const row of rows){
   expect(row.symbolsOpacity,row.title!).toBe(1);
   expect(near(row.symbols.right,mains[0]!.symbols.right),row.title!).toBe(true);
   expect(row.titleBox.right,row.title!).toBeLessThanOrEqual(row.symbols.left+0.5);
   expect(row.outside,row.title!).toEqual([]);
  }
  // Finger-sized chevron.
  const chevron=(await page.locator('.chat-sidebar .chat-fold').boundingBox())!;
  expect(chevron.width).toBeGreaterThanOrEqual(32);expect(chevron.height).toBeGreaterThanOrEqual(32);
  // The sheet is on screen over the conversation (not still sliding in).
  const sheet=(await page.locator('.chat-sidebar').boundingBox())!;
  expect(sheet.x).toBeGreaterThanOrEqual(-0.5);expect(sheet.x+sheet.width).toBeLessThanOrEqual(390.5);
  expect(await page.evaluate(()=>{const row=document.querySelector('.chat-sidebar .chat-row .chat-thread-title')!,box=row.getBoundingClientRect();return document.elementFromPoint(box.left+4,box.top+box.height/2)?.closest('.chat-sidebar')!==null;})).toBe(true);
  await page.screenshot({path:`${shots}/mobile-390.png`});
  await page.close();
 },90_000);
 it('tarsus-session-menu remains visible on a short viewport with reduced motion',async()=>{
  const page=await open(390,'light',true,true);
  try{
   const row=page.locator('.chat-sidebar .chat-row').first();await row.scrollIntoViewIfNeeded();
   await row.locator('.chat-thread').press('Shift+F10');
   const menu=row.getByRole('menu',{name:'대화 관리'});await menu.waitFor({state:'visible'});
   const result=await menu.evaluate(el=>{const r=el.getBoundingClientRect();const x=Math.min(innerWidth-1,Math.max(0,r.left+10)),y=Math.min(innerHeight-1,Math.max(0,r.bottom-10));return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,hit:el.contains(document.elementFromPoint(x,y))};});
   expect(result.left).toBeGreaterThanOrEqual(8);expect(result.right).toBeLessThanOrEqual(382);
   expect(result.top).toBeGreaterThanOrEqual(8);expect(result.bottom).toBeLessThanOrEqual(412);expect(result.hit).toBe(true);
   await page.keyboard.press('Escape');expect(await row.locator('.chat-thread').evaluate(el=>el===document.activeElement)).toBe(true);
  }finally{await page.close();}
 },90_000);

});
