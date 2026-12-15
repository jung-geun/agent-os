import {mkdir} from 'node:fs/promises';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {fileURLToPath} from 'node:url';
import {createServer,type Plugin,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {applySharedOperations,defaultSharedDesktopDocument,type SharedDesktopDocument,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * The whole web console (apps/web/src/main.tsx, real stylesheets) in a real browser at phone, tablet and desktop widths, against
 * a fake backend served by the Vite dev server itself: a live shared-desktop document (snapshot stream, operations applied with the
 * real contract code) and the UI audit's API fixtures. It checks the mobile shell (mobile-shell.ts: ≤1024px): no window frames, a
 * tab bar of the open apps instead of the Dock, notifications in the account button, no export in the chat, and the chat channel
 * (Discord · 서버 #채널) on the line under the conversation title; and that 1280px keeps the desktop.
 * MOBILE_SHELL_SHOTS=/tmp/agentos-mobile-shots writes screenshots (chat, control panel, launcher, account menu, session sheet).
 */
const appRoot=fileURLToPath(new URL('../../apps/web',import.meta.url)),repoRoot=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.MOBILE_SHELL_SHOTS;
const discordSession=uuid(801);
const origin={kind:'guild',channelId:'1234567890',channelName:'agent-os',guildId:'31313131',guildName:"Example's 서버",userId:'77777',userName:'알렉스'};

let revision=0,sharedDoc:SharedDesktopDocument=defaultSharedDesktopDocument();
const streams=new Set<ServerResponse>();
function snapshot(){return {revision,document:sharedDoc};}
function broadcast(){for(const stream of streams)stream.write('event: snapshot\ndata: '+JSON.stringify(snapshot())+'\n\n');}
function apply(operations:SharedDesktopOperation[]){sharedDoc=applySharedOperations(sharedDoc,operations,revision===0);revision++;broadcast();}
/** The chat and the control panel are open, the chat in front. */
function reset(){
 revision=0;sharedDoc=defaultSharedDesktopDocument();
 apply([{op:'open',app:'control-panel',rectangle:{x:80,y:40,width:900,height:640}},{op:'open',app:'task-console',rectangle:{x:120,y:60,width:1000,height:700}}]);
}
const json=(response:ServerResponse,status:number,body:unknown)=>{response.statusCode=status;response.setHeader('content-type','application/json');response.end(JSON.stringify(body));};
const read=(request:IncomingMessage)=>new Promise<string>(resolve=>{let body='';request.on('data',chunk=>{body+=chunk;});request.on('end',()=>resolve(body));});
function stream(request:IncomingMessage,response:ServerResponse,first?:string){
 response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',connection:'keep-alive'});
 response.write('retry: 600000\n\n');if(first)response.write(first);
 return response;
}
/** The newest main conversation is a Discord server channel. */
function fixture(pathname:string,query:URLSearchParams){
 if(pathname==='/api/native-agent/sessions'){
  const items=structuredClone((answer('GET',pathname,query)!.body as {items:{id:string;channel:string;origin?:unknown}[]}).items);
  const discord=items.find(item=>item.id===discordSession)!;discord.origin=origin;
  return {items:[discord,...items.filter(item=>item!==discord)]};
 }
 if(pathname==='/api/native-agent/sessions/'+discordSession){
  const body=structuredClone(answer('GET','/api/native-agent/sessions/'+uuid(800),query)!.body as {session:Record<string,unknown>});
  body.session={...body.session,id:discordSession,title:'오케스트레이터 1단계 구현과 모바일 화면 개편 논의',channel:'discord',externalRef:'1234567890',origin};
  return body;
 }
 return answer('GET',pathname,query)?.body;
}
const backend:Plugin={name:'agentos-fake-backend',configureServer(server){
 server.middlewares.use((request,response,next)=>{
  const url=new URL(request.url??'/','http://local'),method=request.method??'GET';
  if(!url.pathname.startsWith('/api/')&&!url.pathname.startsWith('/health/'))return next();
  void (async()=>{
   if(url.pathname==='/health/ready')return json(response,200,{ready:true});
   if(url.pathname==='/api/shell/session')return json(response,200,{principal:{id:'owner-1'},csrfToken:'csrf'});
   if(url.pathname==='/api/shared-desktop/events'){const live=stream(request,response,'event: snapshot\ndata: '+JSON.stringify(snapshot())+'\n\n');streams.add(live);request.on('close',()=>streams.delete(live));return;}
   if(url.pathname==='/api/events'||url.pathname==='/api/shell/events'||(request.headers.accept??'').includes('text/event-stream')){const live=stream(request,response);request.on('close',()=>live.end());return;}
   if(url.pathname==='/api/shared-desktop')return json(response,200,snapshot());
   if(url.pathname==='/api/shared-desktop/operations'&&method==='POST'){
    const body=JSON.parse(await read(request)) as {operations:SharedDesktopOperation[]};
    try{apply(body.operations);return json(response,200,snapshot());}catch(error){return json(response,409,{error:{code:'refused',message:String(error)}});}
   }
   if(url.pathname==='/api/shared-desktop/presence'||url.pathname==='/api/shell/state')return json(response,200,{});
   if(url.pathname==='/api/shell/approvals')return json(response,200,{items:[]});
   if(method!=='GET')return json(response,409,{error:{code:'test_unmocked',message:'테스트 응답이 없습니다.'}});
   const body=fixture(url.pathname,url.searchParams);
   return body===undefined?json(response,404,{error:{code:'test_unmocked',message:'테스트 응답이 없습니다.'}}):json(response,200,body);
  })();
 });
}};

let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
const sizes:Record<number,number>={390:844,768:1024,1024:768,1280:800};

describe.skipIf(chrome===null)('mobile shell (≤1024px) and desktop (1280px)',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root:appRoot,configFile:false,logLevel:'error',cacheDir:'/tmp/agentos-mobile-shell-vite',plugins:[backend],
   server:{host:'127.0.0.1',port:0,fs:{allow:[repoRoot]},hmr:false,watch:null},optimizeDeps:{entries:['src/main.tsx']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  if(shots)await mkdir(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{for(const live of streams)live.end();await browser?.close();await server?.close();});

 async function open(width:number):Promise<{page:Page;errors:string[]}>{
  reset();
  const page=await browser.newPage({viewport:{width,height:sizes[width]??900},deviceScaleFactor:2,locale:'ko-KR',timezoneId:'Asia/Seoul',hasTouch:width<=1024});
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message.split('\n')[0]!));
  await page.goto(base+'/');
  await page.waitForSelector('.desktop-window[data-app="task-console"][data-active="true"] .chat-main-head h1',{timeout:60_000});
  await page.waitForFunction(()=>document.querySelector('.chat-main-head h1')?.textContent?.includes('오케스트레이터'),undefined,{timeout:20_000});
  await page.waitForTimeout(400);
  return {page,errors};
 }
 const shot=async(page:Page,name:string)=>{if(shots)await page.screenshot({path:`${shots}/${name}.png`,animations:'disabled'});};

 for(const width of [390,768,1024,1280]){
  const mobile=width<=1024;
  it(`${width}px: ${mobile?'mobile shell':'desktop'} layout`,async()=>{
   const {page,errors}=await open(width);
   const layout=await page.evaluate(()=>{
    const shell=document.querySelector('.web-desktop')!,stage=document.querySelector('.desktop-stage')!.getBoundingClientRect(),frame=document.querySelector('.desktop-window[data-active="true"]')!.getBoundingClientRect();
    const bar=document.querySelector('.desktop-topbar')!,h1=document.querySelector('.chat-main-head h1')!.getBoundingClientRect(),source=document.querySelector('.chat-main-source');
    const controls=[...bar.querySelectorAll('button')].filter(node=>node.getClientRects().length).map(node=>node.getBoundingClientRect());
    return {
     shell:shell.getAttribute('data-shell'),
     titlebars:document.querySelectorAll('.desktop-window-titlebar,.desktop-window-controls,.desktop-window-resize').length,
     fills:Math.abs(frame.left-stage.left)<1&&Math.abs(frame.top-stage.top)<1&&Math.abs(frame.width-stage.width)<1&&Math.abs(frame.height-stage.height)<1,
     dock:!!document.querySelector('.dos-dock'),
     tabs:[...document.querySelectorAll('.mobile-tabbar .mobile-tab[data-app]')].map(node=>node.getAttribute('data-app')),
     current:document.querySelector('.mobile-tabbar [aria-current="page"]')?.getAttribute('data-app')??null,
     tabbarBottom:document.querySelector('.mobile-tabbar-area')?.getBoundingClientRect().bottom??null,
     bell:!!document.querySelector('.notification-bell'),
     chip:!!document.querySelector('.shared-desktop-status'),
     clock:!!document.querySelector('.desktop-clock'),
     badge:document.querySelector('.desktop-account-trigger .desktop-account-badge')?.textContent??null,
     accountLabel:document.querySelector('.desktop-account-trigger')?.getAttribute('aria-label')??'',
     title:document.querySelector('.mobile-app-title')?.textContent??null,
     exported:[...document.querySelectorAll('.chat-export summary')].some(node=>node.getClientRects().length>0),
     source:source?.textContent??null,
     sourceBelowTitle:source?source.getBoundingClientRect().top>=h1.bottom-1:null,
     originBadge:document.querySelector('.chat-main-head .chat-origin')?.textContent??null,
     barOverflow:bar.scrollWidth-bar.clientWidth,
     outside:controls.filter(rect=>rect.left<-1||rect.right>innerWidth+1).length,
     overlap:controls.some((a,i)=>controls.some((b,j)=>j>i&&Math.min(a.right,b.right)-Math.max(a.left,b.left)>2&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>2)),
    };
   });
   expect(errors).toEqual([]);
   expect(layout.barOverflow).toBeLessThanOrEqual(0);
   expect(layout.outside).toBe(0);
   expect(layout.overlap).toBe(false);
   if(mobile){
    expect(layout).toMatchObject({shell:'mobile',titlebars:0,fills:true,dock:false,tabs:['control-panel','task-console'],current:'task-console',bell:false,chip:false,clock:false,title:'에이전트 채팅',exported:false,sourceBelowTitle:true,originBadge:null});
    expect(layout.tabbarBottom).toBeCloseTo(sizes[width]!,0);
    expect(layout.badge).toMatch(/^\d+$/);
    expect(layout.accountLabel).toContain('알림');
    expect(layout.source).toBe("Discord · Example's 서버 #agent-os");
   }else{
    expect(layout).toMatchObject({shell:'desktop',dock:true,tabs:[],bell:true,chip:true,clock:true,badge:null,title:null,exported:true,source:null,originBadge:"Discord · Example's 서버 #agent-os"});
    expect(layout.titlebars).toBeGreaterThan(0);
   }
   await shot(page,`${width}-chat`);
   await page.close();
  },120_000);
 }

 for(const width of [390,768,1024]){
  it(`${width}px: the account button holds the notifications; tabs switch and close apps`,async()=>{
   const {page,errors}=await open(width);
   await page.locator('.desktop-account-trigger').click();
   const sheet=page.locator('.desktop-account-popover');
   await expect.poll(()=>sheet.evaluate(node=>node.matches(':popover-open'))).toBe(true);
   expect(await sheet.locator('.desktop-account-notifications .notification-header h2').textContent()).toBe('알림');
   const box=(await sheet.boundingBox())!;
   expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width+0.5);
   await shot(page,`${width}-account-menu`);
   await page.keyboard.press('Escape');
   await expect.poll(()=>sheet.evaluate(node=>node.matches(':popover-open'))).toBe(false);

   // Tap the control panel tab: it becomes the current app; the chat stays open in the bar.
   await page.locator('.mobile-tab[data-app="control-panel"]').click();
   await page.waitForSelector('.desktop-window[data-app="control-panel"][data-active="true"]');
   expect(await page.locator('.mobile-tabbar [aria-current="page"]').getAttribute('data-app')).toBe('control-panel');
   expect(await page.locator('.mobile-app-title').textContent()).toBe('제어판');
   await page.waitForTimeout(500);
   await shot(page,`${width}-control-panel`);

   // The launcher lists the open apps first; new apps open from it.
   await page.locator('.dos-apps-trigger').click();
   await page.waitForSelector('.dos-apps-panel:popover-open .dos-open-apps');
   expect(await page.locator('.dos-open-apps .dos-open-app').allTextContents()).toEqual(['제어판','에이전트 채팅']);
   await shot(page,`${width}-launcher`);
   await page.keyboard.press('Escape');

   // Long press (touch) on the chat tab opens its menu; 앱 닫기 closes the app and its tab.
   const chatTab=page.locator('.mobile-tab[data-app="task-console"]'),tabBox=(await chatTab.boundingBox())!;
   const client=await page.context().newCDPSession(page);
   const point={x:tabBox.x+tabBox.width/2,y:tabBox.y+tabBox.height/2};
   await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
   await page.waitForTimeout(650);
   await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   const menu=page.locator('.mobile-tab-menu');
   await expect.poll(()=>menu.evaluate(node=>node.matches(':popover-open'))).toBe(true);
   expect(await page.locator('.desktop-window[data-app="control-panel"]').getAttribute('data-active')).toBe('true');
   await menu.getByRole('menuitem',{name:'앱 닫기'}).click();
   await expect.poll(()=>page.locator('.mobile-tab[data-app]').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('data-app')))).toEqual(['control-panel']);
   expect(sharedDoc.windows.map(window=>window.app)).toEqual(['control-panel']);

   // 홈 shows the app shortcuts; the open app stays in the bar.
   await page.locator('.mobile-tab-home').click();
   await expect.poll(()=>page.locator('.mobile-tab-home').getAttribute('aria-current')).toBe('page');
   expect(await page.locator('.mobile-app-title').textContent()).toBe('홈');
   expect(await page.locator('.desktop-shortcuts').isVisible()).toBe(true);
   expect(await page.locator('.desktop-window:not([hidden])').count()).toBe(0);
   await shot(page,`${width}-home`);
   expect(errors).toEqual([]);
   await page.close();
  },120_000);
 }

 it('390px: the session list is a wide dimmed sheet that closes from ✕, a tap outside and Escape',async()=>{
  const {page,errors}=await open(390);
  const toggle=page.locator('.chat-list-toggle');
  for(const close of ['backdrop','button','escape'] as const){
   await toggle.click();
   // The sheet slides in (transform transition): measure once it has arrived.
   await expect.poll(()=>page.evaluate(()=>Math.round(document.querySelector('.chat-sidebar')!.getBoundingClientRect().left-document.querySelector('.agent-chat')!.getBoundingClientRect().left))).toBe(0);
   const state=await page.evaluate(()=>{const list=document.querySelector('.chat-sidebar')!.getBoundingClientRect(),chat=document.querySelector('.agent-chat')!.getBoundingClientRect(),backdrop=document.querySelector('.chat-list-backdrop');return {ratio:list.width/chat.width,left:list.left-chat.left,backdrop:!!backdrop&&getComputedStyle(backdrop).display!=='none',close:getComputedStyle(document.querySelector('.chat-sidebar-close')!).display!=='none'};});
   expect(state.ratio).toBeGreaterThanOrEqual(0.85);expect(Math.abs(state.left)).toBeLessThan(1);expect(state.backdrop).toBe(true);expect(state.close).toBe(true);
   if(close==='backdrop'){await shot(page,'390-session-sheet');await page.mouse.click(380,500);}
   else if(close==='button')await page.locator('.chat-sidebar-close').click();
   else await page.keyboard.press('Escape');
   await expect.poll(()=>page.locator('.agent-chat').getAttribute('data-list')).toBe('closed');
   expect(await page.locator('.chat-list-backdrop').count()).toBe(0);
  }
  expect(errors).toEqual([]);
  await page.close();
 },120_000);

 it('1280px: the desktop keeps frames, the Dock and the bell',async()=>{
  const {page}=await open(1280);
  await page.locator('.dos-apps-trigger').click();
  await page.waitForSelector('.dos-apps-panel:popover-open');
  expect(await page.locator('.dos-open-apps').count()).toBe(0);
  await shot(page,'1280-launcher');
  await page.keyboard.press('Escape');
  await page.locator('.desktop-account-trigger').click();
  await page.waitForSelector('.desktop-account-popover:popover-open');
  expect(await page.locator('.desktop-account-popover .desktop-account-notifications').count()).toBe(0);
  await shot(page,'1280-account-menu');
  await page.keyboard.press('Escape');
  await page.locator('.dos-dock-launch[aria-label^="제어판"]').click();
  await page.waitForSelector('.desktop-window[data-app="control-panel"][data-active="true"]');
  await page.waitForTimeout(500);
  await shot(page,'1280-control-panel');
  await page.close();
 },120_000);
});
