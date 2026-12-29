import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir} from 'node:fs/promises';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {fileURLToPath} from 'node:url';
import {createServer,type Plugin,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {applySharedOperations,defaultSharedDesktopDocument,type SharedDesktopDocument,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {answer,uuid} from './ui-window-audit-fixtures.ts';
import {TOAST_MS} from '../../apps/web/src/notification-center.ts';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';

/*
 * The whole web console (apps/web/src/main.tsx, real stylesheets) in a real browser at phone, tablet and desktop widths, against
 * a fake backend served by the Vite dev server itself: a live shared-desktop document (snapshot stream, operations applied with the
 * real contract code) and the UI audit's API fixtures. It checks the mobile shell (mobile-shell.ts: ≤1024px): no window frames, a
 * tab bar of the open apps instead of the Dock, notifications in the account button, no export in the chat, and the chat channel
 * (Discord · 서버 #채널) on the line under the conversation title; and that 1280px keeps the desktop.
 * The dark theme (color-scheme.ts) on the whole shell: chosen in 설정 or by the system, applied before the first frame, and no shell
 * surface (menu bar, Dock, tab bar, popovers) left light or with unreadable text.
 * MOBILE_SHELL_SHOTS=/tmp/agentos-mobile-shots writes screenshots (chat, control panel, launcher, account menu, session sheet).
 */
const appRoot=fileURLToPath(new URL('../../apps/web',import.meta.url)),repoRoot=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.MOBILE_SHELL_SHOTS;
const discordSession=uuid(801);
const origin={kind:'guild',channelId:'1234567890',channelName:'agent-os',guildId:'31313131',guildName:"Example's 서버",userId:'77777',userName:'알렉스'};

let revision=0,sharedDoc:SharedDesktopDocument=defaultSharedDesktopDocument();
const streams=new Set<ServerResponse>(),ownerStreams=new Set<ServerResponse>();
function snapshot(){return {revision,document:sharedDoc};}
function broadcast(){for(const stream of streams)stream.write('event: snapshot\ndata: '+JSON.stringify(snapshot())+'\n\n');}
function apply(operations:SharedDesktopOperation[]){sharedDoc=applySharedOperations(sharedDoc,operations,revision===0);revision++;broadcast();}
/** The chat and the control panel are open, the chat in front. */
function reset(settingsPath?:string){
 revision=0;sharedDoc=defaultSharedDesktopDocument();
 apply([{op:'open',app:'control-panel',...settingsPath?{path:settingsPath}:{},rectangle:{x:80,y:40,width:900,height:640}},{op:'open',app:'task-console',rectangle:{x:120,y:60,width:1000,height:700}}]);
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
 if(pathname==='/api/standalone-control')return {reportedAt:'2026-01-01T00:00:00.000Z',eventCursor:'1200',items:[]};
 if(pathname==='/api/native-agent/import/candidates')return {items:Array.from({length:35},(_,i)=>({path:`/sessions/example-${i}.jsonl`,source:'codex',bytes:2048,modifiedAt:'2026-01-01',imported:false}))};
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
   if(url.pathname==='/api/events'){const live=stream(request,response);ownerStreams.add(live);live.on('close',()=>ownerStreams.delete(live));return;}
   if(url.pathname==='/api/shell/events'||(request.headers.accept??'').includes('text/event-stream')){const live=stream(request,response);request.on('close',()=>live.end());return;}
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
  server=await createServer({root:appRoot,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-mobile-shell-vite'),plugins:[backend],
   server:{host:'127.0.0.1',port:0,fs:{allow:[repoRoot]},hmr:false,watch:null},optimizeDeps:{entries:['src/main.tsx']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  if(shots)await mkdir(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{for(const live of [...streams,...ownerStreams])live.end();await browser?.close();await server?.close();});

 /** theme: 'dark' saves 다크 before the page loads; 'system-dark' leaves 시스템 따라가기 with the browser in dark. */
 async function open(width:number,theme?:'dark'|'system-dark',height=sizes[width]??900,settingsPath?:string):Promise<{page:Page;errors:string[]}>{
  reset(settingsPath);
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:2,locale:'ko-KR',timezoneId:'Asia/Seoul',hasTouch:width<=1024,colorScheme:theme==='system-dark'?'dark':'light'});
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message.split('\n')[0]!));
  if(theme==='dark')await page.addInitScript(key=>localStorage.setItem(key,'dark'),colorSchemeStorageKey);
  // The scheme the first frame is drawn with (index.html's inline script runs while the head is parsed, before any frame).
  await page.addInitScript(()=>requestAnimationFrame(()=>{(window as unknown as {firstFrameScheme:string|null}).firstFrameScheme=document.documentElement.getAttribute('data-color-scheme');}));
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
   expect(await page.locator('.mobile-app-title').textContent()).toBe('설정');
   await page.waitForTimeout(500);
   await shot(page,`${width}-control-panel`);

   // The launcher lists the open apps first; new apps open from it.
   await page.locator('.dos-apps-trigger').click();
   await page.waitForSelector('.dos-apps-panel:popover-open .dos-open-apps');
   expect(await page.locator('.dos-open-apps .dos-open-app').allTextContents()).toEqual(['설정','에이전트 채팅']);
   await shot(page,`${width}-launcher`);
   await page.keyboard.press('Escape');

   // Long press (touch) on the chat tab opens its menu; 앱 닫기 closes the app and its tab.
   const chatTab=page.locator('.mobile-tab[data-app="task-console"]'),tabBox=(await chatTab.boundingBox())!;
   const client=await page.context().newCDPSession(page);
   const point={x:tabBox.x+tabBox.width/2,y:tabBox.y+tabBox.height/2};
   await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
   // Held until the page's own long-press timer (tabLongPressMs, 500ms) has surely run: a timer queued behind it fires after it, so
   // waiting for one queued in the page (not wall time in the test) holds long enough even when the browser is slow.
   await page.evaluate(()=>new Promise<void>(resolve=>setTimeout(()=>requestAnimationFrame(()=>resolve()),650)));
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

 async function dialogBounds(page:Page){
  return page.getByRole('dialog').evaluate(node=>{
   const r=node.getBoundingClientRect(),top=document.elementFromPoint(4,4),bottom=document.elementFromPoint(4,innerHeight-4);
   return {top:r.top,bottom:innerHeight-r.bottom,barsCovered:!!top?.closest('.ui-modal-layer,.session-dialog-backdrop')&&!!bottom?.closest('.ui-modal-layer,.session-dialog-backdrop')};
  });
 }

 it('tarsus-modal-short-mobile: bounds, shell coverage, and focus on a resized viewport',async()=>{
  const {page}=await open(390,undefined,844,'/agent-settings/cli-accounts');
  try{
   await page.emulateMedia({reducedMotion:'reduce'});
   await page.locator('.mobile-tab[data-app="control-panel"]').click();
   const opener=page.getByRole('button',{name:'계정 추가',exact:true});
   await opener.click();
   const dialog=page.getByRole('dialog',{name:'CLI 계정 추가'}),initial=dialog.getByRole('textbox',{name:'별칭'});
   await expect.poll(()=>initial.evaluate(node=>node===document.activeElement)).toBe(true);
   await page.setViewportSize({width:390,height:300});
   const bounds=await dialogBounds(page);
   expect(bounds.top).toBeGreaterThanOrEqual(15.5);expect(bounds.bottom).toBeGreaterThanOrEqual(15.5);expect(bounds.barsCovered).toBe(true);
   expect(await dialog.evaluate(node=>getComputedStyle(node).animationName)).toBe('none');
   // A software keyboard may shrink the visual viewport without changing innerHeight.
   await page.evaluate(()=>{
    const viewport=window.visualViewport!;
    Object.defineProperty(viewport,'height',{configurable:true,value:innerHeight-70});
    viewport.dispatchEvent(new Event('resize'));
   });
   expect((await dialogBounds(page)).bottom).toBeGreaterThanOrEqual(85.5);
   const close=dialog.getByRole('button',{name:'닫기',exact:true}),cancel=dialog.getByRole('button',{name:'취소'});
   await close.focus();await page.keyboard.press('Shift+Tab');
   await expect.poll(()=>cancel.evaluate(node=>node===document.activeElement)).toBe(true);
   await page.keyboard.press('Tab');
   await expect.poll(()=>close.evaluate(node=>node===document.activeElement)).toBe(true);
   await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
   expect(await opener.evaluate(node=>node===document.activeElement)).toBe(true);
  }finally{await page.close();}
 },120_000);

 it('tarsus-session-dialog: a long import list scrolls between fixed header and actions',async()=>{
  const {page}=await open(390,undefined,360);
  try{
   await page.locator('.chat-list-toggle').click();
   await page.getByRole('button',{name:'세션 가져오기',exact:true}).click();
   const dialog=page.getByRole('dialog',{name:'세션 가져오기'});
   await dialog.getByText('sessions/example-34.jsonl').waitFor();
   const bounds=await dialogBounds(page);
   expect(bounds.top).toBeGreaterThanOrEqual(15.5);expect(bounds.bottom).toBeGreaterThanOrEqual(15.5);expect(bounds.barsCovered).toBe(true);
   const body=dialog.locator('.session-dialog-body'),title=dialog.locator('header'),cancel=dialog.getByRole('button',{name:'취소'});
   const before=[await title.boundingBox(),await cancel.boundingBox()];
   expect(before[1]!.y+before[1]!.height).toBeLessThanOrEqual(344);
   expect(await body.evaluate(node=>{node.scrollTop=node.scrollHeight;return node.scrollTop;})).toBeGreaterThan(0);
   expect([await title.boundingBox(),await cancel.boundingBox()]).toEqual(before);
   await cancel.click();await dialog.waitFor({state:'detached'});
  }finally{await page.close();}
 },120_000);

 it('tarsus-toast-boundary: the short mobile stack stays above the bar and pauses on focus',async()=>{
  const {page}=await open(390,undefined,300);
  try{
   await page.emulateMedia({reducedMotion:'reduce'});await page.clock.install();
   await expect.poll(()=>ownerStreams.size).toBe(1);
   for(let i=1;i<=4;i++)for(const response of ownerStreams){
    response.write(`id: ${1200+i}\ndata: ${JSON.stringify({type:'remote.connection_proposed',payload:{id:uuid(i),actor:{kind:'owner',id:'owner-1'},name:'넓은내용'.repeat(20),endpoint:'끝'.repeat(80)}})}\n\n`);
   }
   const stack=page.locator('.notification-toasts'),cards=stack.locator('.notification-toast');
   await expect.poll(()=>cards.count()).toBe(3);
   const box=(await stack.boundingBox())!,bar=(await page.locator('.mobile-tabbar-area').boundingBox())!;
   expect(bar.y-box.y-box.height).toBeCloseTo(16,0);
   expect(box.y).toBeGreaterThanOrEqual(16);
   expect(await stack.evaluate(node=>node.scrollHeight-node.clientHeight)).toBeGreaterThan(0);
   const copy=cards.last().locator('.notification-toast-copy');
   expect(await copy.evaluate(node=>node.scrollHeight-node.clientHeight)).toBeGreaterThan(0);
   const close=cards.last().getByRole('button',{name:/알림 닫기/});
   await close.focus();await page.clock.runFor(TOAST_MS+1000);
   expect(await cards.count()).toBe(3);
   await close.press('Enter');await expect.poll(()=>cards.count()).toBe(2);
   await page.clock.runFor(TOAST_MS+1000);await expect.poll(()=>cards.count()).toBe(0);
  }finally{await page.close();}
 },120_000);

 /** Shell surfaces in dark: text below 4.5:1 on its (alpha-blended) background, and opaque light boxes (luminance > .5, > 1500px²). */
 function darkScan(selectors:string[]){
  const parse=(value:string)=>{const parts=value.match(/[\d.]+/g)?.map(Number)??[0,0,0,0];const scale=value.startsWith('color(')?255:1;return {r:parts[0]!*scale,g:parts[1]!*scale,b:parts[2]!*scale,a:parts[3]??1};};
  const lum=(c:{r:number;g:number;b:number})=>{const f=(v:number)=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;};return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);};
  const background=(node:Element)=>{
   const layers:{r:number;g:number;b:number;a:number}[]=[];
   for(let at:Element|null=node;at;at=at.parentElement){const c=parse(getComputedStyle(at).backgroundColor);if(c.a>0)layers.push(c);if(c.a>=0.999)break;}
   let base=parse(getComputedStyle(document.documentElement).backgroundColor);if(base.a<0.999)base={r:18,g:20,b:23,a:1};
   for(const layer of layers.reverse())base={r:layer.r*layer.a+base.r*(1-layer.a),g:layer.g*layer.a+base.g*(1-layer.a),b:layer.b*layer.a+base.b*(1-layer.a),a:1};
   return base;
  };
  const low:string[]=[],bright:string[]=[];
  for(const root of selectors.flatMap(selector=>[...document.querySelectorAll(selector)])){
   for(const node of [root,...root.querySelectorAll('*')]){
    const style=getComputedStyle(node),rect=node.getBoundingClientRect();
    if(!rect.width||!rect.height||style.visibility==='hidden'||node.closest('[hidden],svg'))continue;
    const fill=parse(style.backgroundColor);
    if(fill.a>=0.9&&rect.width*rect.height>1500&&lum(fill)>0.5)bright.push(node.className.toString().slice(0,60)+' '+style.backgroundColor);
    const text=[...node.childNodes].some(child=>child.nodeType===3&&child.textContent!.trim());
    if(!text||Number(style.opacity)<0.6)continue;
    const fg=parse(style.color),bg=background(node),a=lum(fg)*fg.a+lum(bg)*(1-fg.a),b=lum(bg),ratio=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
    if(ratio<4.5)low.push(`${node.className.toString().slice(0,50)} "${node.textContent!.trim().slice(0,24)}" ${ratio.toFixed(2)}`);
   }
  }
  return {low,bright};
 }
 for(const [width,theme] of [[390,'dark'],[1280,'dark'],[768,'system-dark']] as const){
  it(`${width}px, ${theme==='dark'?'다크 chosen':'system in dark'}: the whole shell is dark from the first frame and readable`,async()=>{
   const {page,errors}=await open(width,theme);
   expect(await page.evaluate(()=>(window as unknown as {firstFrameScheme:string|null}).firstFrameScheme)).toBe('dark');
   expect(await page.evaluate(()=>document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content)).toBe('#121417');
   const surfaces=width<=1024?['.desktop-topbar','.mobile-tabbar-area']:['.desktop-topbar','.dos-dock','.desktop-window-titlebar'];
   const scans:Record<string,{low:string[];bright:string[]}>={bar:await page.evaluate(darkScan,surfaces)};
   await shot(page,`${width}-dark-chat`);
   await page.locator('.desktop-account-trigger').click();
   await page.waitForSelector('.desktop-account-popover:popover-open');
   await page.waitForTimeout(300);
   scans.account=await page.evaluate(darkScan,['.desktop-account-popover']);
   await shot(page,`${width}-dark-account-menu`);
   await page.keyboard.press('Escape');
   await page.locator('.dos-apps-trigger').click();
   await page.waitForSelector('.dos-apps-panel:popover-open');
   await page.waitForTimeout(300);
   scans.launcher=await page.evaluate(darkScan,['.dos-apps-panel']);
   await shot(page,`${width}-dark-launcher`);
   await page.keyboard.press('Escape');
   if(width>1024){
    await page.locator('.notification-bell').click();
    await page.waitForTimeout(400);
    scans.notifications=await page.evaluate(darkScan,['.notification-center:popover-open','.notification-panel']);
    await shot(page,`${width}-dark-notifications`);
    await page.keyboard.press('Escape');
    const item=page.locator('.desktop-topbar .menubar-item').first();
    if(await item.count()){
     await item.click();await page.waitForSelector('.menubar-popover:popover-open');await page.waitForTimeout(300);
     scans.menubar=await page.evaluate(darkScan,['.menubar-popover']);
     await shot(page,`${width}-dark-menubar`);
     await page.keyboard.press('Escape');
    }
   }
   expect(scans).toEqual(Object.fromEntries(Object.keys(scans).map(key=>[key,{low:[],bright:[]}])));
   expect(errors).toEqual([]);
   await page.close();
  },120_000);
 }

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
  await page.locator('.dos-dock-launch[aria-label^="설정"]').click();
  await page.waitForSelector('.desktop-window[data-app="control-panel"][data-active="true"]');
  await page.waitForTimeout(500);
  await shot(page,'1280-control-panel');
  await page.close();
 },120_000);
 for(const width of [390,1280])it(`tarsus-panel-placement stays within the usable viewport (${width}px)`,async()=>{
  const {page,errors}=await open(width);
  try{
   await page.emulateMedia({reducedMotion:'reduce'});
   if(width===390)await page.setViewportSize({width:390,height:420});
   const check=async(selector:string)=>{
    const panel=page.locator(selector);await panel.waitFor({state:'visible'});
    await expect.poll(()=>panel.getAttribute('data-placed')).toBe('');
    const bounds=await panel.evaluate(el=>{
     const r=el.getBoundingClientRect(),bar=document.querySelector('.desktop-topbar')!.getBoundingClientRect();
     const foot=document.querySelector('.mobile-tabbar-area,.dos-dock-area,.desktop-taskbar')?.getBoundingClientRect();
     return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,bar:bar.bottom,foot:foot?.top??innerHeight,width:innerWidth,height:innerHeight};
    });
    expect(bounds.left).toBeGreaterThanOrEqual(7);expect(bounds.right).toBeLessThanOrEqual(bounds.width-7);
    expect(bounds.top).toBeGreaterThanOrEqual(bounds.bar+7);expect(bounds.bottom).toBeLessThanOrEqual(bounds.foot-7);
   };
   await page.locator('.desktop-account-trigger').focus();await page.keyboard.press('Enter');await check('.desktop-account-popover:popover-open');await page.keyboard.press('Escape');
   await page.locator('.menubar-item:visible').first().focus();await page.keyboard.press('Enter');await check('.menubar-popover:popover-open');await page.keyboard.press('Escape');
   if(width===1280){await page.locator('.notification-bell').click();await check('.notification-center[popover]:popover-open');await page.keyboard.press('Escape');}
   const attachment=page.getByRole('button',{name:'첨부·음성 메뉴'}).first();
   await attachment.press('Enter');await check('.chat-plus-menu:popover-open');await page.keyboard.press('Escape');
   expect(errors).toEqual([]);
  }finally{await page.close();}
 },120_000);

});
