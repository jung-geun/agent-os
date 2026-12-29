import {createSocket,type Socket} from 'node:dgram';
import {createServer,type Server} from 'node:http';
import {createServer as createTcpServer,type AddressInfo,type Server as TcpServer} from 'node:net';
import Fastify,{type FastifyInstance} from 'fastify';
import {chromium,firefox,webkit,type Browser,type BrowserContext,type Frame,type Page} from 'playwright';
import {afterAll,afterEach,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {readStudioFrameMessage,studioBytes,studioFramePath,type StudioFrameMessage} from '@agent-os/contracts/studio';
import {registerStudioRoutes} from '../../apps/control/src/studio-routes.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {hintPage,hintWays,historyPage,historyWays,hostilePage,leavingPage,leavingPages,rtcPage,rtcWays} from './studio-hostile-page.ts';
import {hintBrowser,nameRecorder} from './studio-name-recorder.ts';

/*
 * Hostile artifacts in a real browser (docs/artifacts.md): a fake console with the real frame route, a session cookie and an /api/secret,
 * and an attacker's server that records every request (HTTP and a STUN packet). No attack may reach either. The control tests run the
 * same scripts without the frame's protection, so the recorders are known to work.
 *
 * The same tests run on WebKit (Safari's engine) and Firefox when Playwright has them (`playwright install webkit firefox`); sharing by link
 * stays locked until both pass every one of them (studioFrameIsolation, contracts/studio-share.ts). STUDIO_ENGINES=webkit,firefox makes a missing engine an error
 * instead of a skipped suite.
 */
const wanted=(process.env.STUDIO_ENGINES??'').split(',').map(name=>name.trim()).filter(Boolean);
const launched=async(name:string,start:()=>Promise<Browser>)=>wanted.length&&!wanted.includes(name)?null:start().catch((error:unknown)=>{if(wanted.includes(name))throw error;return null;});
const engines:readonly (readonly [name:'chromium'|'webkit'|'firefox',browser:Browser|null])[]=[
 ['chromium',await launched('chromium',()=>chromium.launch({channel:'chrome',headless:true}).catch(error=>{if(process.env.UI_AUDIT_CHROMIUM==='1')return chromium.launch({headless:true});throw error;}))],
 ['webkit',await launched('webkit',()=>webkit.launch({headless:true}))],
 // Firefox sends no STUN packet to 127.0.0.1 unless told to: without this the recorder of the WebRTC test would prove nothing.
 ['firefox',await launched('firefox',()=>firefox.launch({headless:true,firefoxUserPrefs:{'media.peerconnection.ice.loopback':true}}))],
];
const sessionCookie='console_session=owner-of-this-test';
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
/** The viewer's side of the protocol, as contracts/studio.ts describes it. */
const consolePage=`<!doctype html><title>console</title><p id="own">console</p><script>
window.log=[];window.nonce='nonce-'+crypto.randomUUID();
const send=message=>document.getElementById('view').contentWindow.postMessage({channel:'agentos.studio',v:1,nonce,...message},'*');
// As StudioFrame does (studio-pick.tsx keepTabOpen): Firefox lets a sandboxed frame close a tab that has only one history entry.
if(history.length<2)history.pushState(history.state,'');
window.show=url=>{
 window.log=[];document.getElementById('view')?.remove();
 const frame=document.createElement('iframe');frame.id='view';frame.setAttribute('sandbox','allow-scripts');frame.style.cssText='border:0;width:600px;height:400px';
 frame.onload=()=>send({type:'init'});frame.src=url;document.body.append(frame);
};
window.pick=enabled=>send({type:'pick',enabled});
addEventListener('message',event=>log.push({mine:event.source===document.getElementById('view')?.contentWindow,origin:event.origin,data:event.data}));
</script>`;
interface ConsoleWindow {log:{mine:boolean;origin:string;data:unknown}[];nonce:string;show(url:string):void;pick(enabled:boolean):void}
type Picked=Extract<StudioFrameMessage,{type:'picked'}>;

for(const [engine,started] of engines)describe.skipIf(started===null)('hostile artifacts in a real browser: '+engine,()=>{
 let f:IntegrationFixture,store:StudioStore,app:FastifyInstance,evilServer:Server,stun:Socket,browser:Browser,origin:string,evil:string,unprotected='';
 const hits:string[]=[],consoleHits:string[]=[],frameCookies:string[]=[],stunPackets:number[]=[],connections:string[]=[],contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=started!;
  f=await integrationFixture();
  store=new StudioStore(f.db);
  evilServer=createServer((request,response)=>{
   if(request.url?.startsWith('/framer?')){response.writeHead(200,{'content-type':'text/html'}).end('<script>window.seen=[];addEventListener("message",event=>seen.push(event.data))</script><iframe src="'+origin+decodeURIComponent(request.url.slice(8))+'"></iframe>');return;}
   hits.push(request.method+' '+request.url);
   const script=request.url?.includes('.js');
   // A control popup is a top-level document. Give it an inline icon so Chrome does not request an unmarked /favicon.ico.
   const icon=!script&&request.url?.startsWith('/unprotected/')?'<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E">':'';
   response.writeHead(200,{'access-control-allow-origin':'*','content-type':script?'text/javascript':'text/html'}).end(icon+'/* evil */');
  });
  // Also a connection without a request: a browser may connect to where a page wants to go before it asks whether it may.
  evilServer.on('connection',socket=>{connections.push('from '+socket.remotePort);});
  evilServer.on('upgrade',(request,socket)=>{hits.push('UPGRADE '+request.url);socket.destroy();});
  await new Promise<void>(resolve=>evilServer.listen(0,'127.0.0.1',()=>resolve()));
  evil='http://localhost:'+(evilServer.address() as AddressInfo).port;
  stun=createSocket('udp4');
  stun.on('message',message=>{stunPackets.push(message.length);});
  await new Promise<void>(resolve=>stun.bind(0,'127.0.0.1',()=>resolve()));
  app=Fastify();
  const owner=async(headers:Headers)=>{if(!headers.get('cookie')?.includes(sessionCookie))throw new AppError('unauthorized','Sign in',401);return f.owner;};
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({}));
  app.addHook('onRequest',async request=>{
   if(request.url.includes('/frame'))frameCookies.push(request.headers.cookie??'');
   else if(!['/','/control','/favicon.ico'].includes(request.url))consoleHits.push(request.method+' '+request.url);
  });
  app.addContentTypeParser('*',{parseAs:'string'},(_request,body,done)=>done(null,body));
  registerStudioRoutes(app,{studio:store,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  app.all('/api/secret',async()=>({value:'only for the console'}));
  app.get('/control',async(_request,reply)=>reply.type('text/html').send('<!doctype html>'+unprotected));
  app.get('/',async(_request,reply)=>reply.type('text/html').header('set-cookie',[sessionCookie+'; Path=/; HttpOnly; SameSite=Strict','readable=console-cookie; Path=/; SameSite=Lax']).send(consolePage));
  await app.listen({host:'127.0.0.1',port:0});
  origin='http://127.0.0.1:'+(app.server.address() as AddressInfo).port;
 },120_000);
 const forget=()=>{hits.length=0;consoleHits.length=0;frameCookies.length=0;stunPackets.length=0;connections.length=0;};
 afterEach(async()=>{for(const context of contexts.splice(0))await context.close();forget();});
 afterAll(async()=>{await browser?.close();await app?.close();evilServer?.close();stun?.close();await f?.close();},60_000);

 const open=async()=>{const context=await browser.newContext();contexts.push(context);const page=await context.newPage();await page.goto(origin+'/');return {context,page};};
 const save=async(files:Record<string,string>,entry='index.html')=>(await store.create({title:'x',kind:'web',files,entry},{author:'agent'})).artifact.id;
 async function until<T>(read:()=>Promise<T>,what:string):Promise<NonNullable<T>>{
  for(let attempt=0;attempt<100;attempt++){const value=await read();if(value)return value;await wait(50);}
  throw new Error('timeout: '+what);
 }
 /** WebKit answers an opaque origin's document.cookie with '' instead of an error, although the console has a cookie scripts can read: nothing was read. */
 const refused=(name:string)=>name==='cookie'&&engine==='webkit'?/^(?:refused:\w+|ok:)$/:/^refused:/;
 /** Every message the console accepts, by the contract's own check. */
 const messages=async(page:Page):Promise<StudioFrameMessage[]>=>{
  const {log,nonce}=await page.evaluate(()=>{const {log,nonce}=window as unknown as ConsoleWindow;return {log,nonce};}),frame={};
  return log.flatMap(item=>readStudioFrameMessage({source:item.mine?frame:{},data:item.data},frame,nonce)??[]);
 };
 const picks=async(page:Page)=>(await messages(page)).filter((item):item is Picked=>item.type==='picked');
 const load=(page:Page,id:string)=>page.evaluate(url=>(window as unknown as ConsoleWindow).show(url),studioFramePath(id));
 const show=async(page:Page,files:Record<string,string>,entry='index.html'):Promise<Frame>=>{
  await load(page,await save(files,entry));
  await until(async()=>(await messages(page)).some(item=>item.type==='ready'),'ready');
  return page.frames().find(frame=>frame.parentFrame()?.parentFrame()===page.mainFrame())!;
 };
 const finished=(frame:Frame)=>until(()=>frame.evaluate(()=>(window as unknown as {finished?:Record<string,string>}).finished),'the attacks to finish');
 const pickMode=async(page:Page,frame:Frame,enabled:boolean)=>{
  await page.evaluate(on=>(window as unknown as ConsoleWindow).pick(on),enabled);
  await until(()=>frame.evaluate(on=>(document.documentElement.style.cursor==='crosshair')===on,enabled),'pick mode '+enabled);
 };

 it('control: without the frame\'s protection the same script reaches the cookie, the API and the attacker',async()=>{
  // Marked: a request of this page that arrives late can never be taken for one of the protected page.
  unprotected=hostilePage(evil+'/unprotected',origin);
  const {context,page}=await open();
  await page.goto(origin+'/control').catch(()=>undefined);
  await until(async()=>hits.length>5&&consoleHits.some(hit=>hit.includes('/api/secret')),'the unprotected script to reach the recorders');
  expect(hits.filter(hit=>!hit.includes('/unprotected/'))).toEqual([]);
  expect(hits).toContain('GET /unprotected/no-cors');
  expect(await context.cookies(origin)).toContainEqual(expect.objectContaining({name:'hostile',value:'1'}));
  for(const context of contexts.splice(0))await context.close();
  for(let before=-1;before!==hits.length+consoleHits.length;await wait(1000))before=hits.length+consoleHits.length;
 },60_000);

 // STUDIO_REPEAT=20 looks for a way out that is open only sometimes.
 it.each(Array.from({length:Number(process.env.STUDIO_REPEAT??1)},(_,index)=>index+1))('a hostile page (run %i) reaches no network, cookie, API, storage, window or popup, and cannot forge a message',async()=>{
  const {context,page}=await open(),dialogs:string[]=[],downloads:string[]=[];
  page.on('dialog',dialog=>{dialogs.push(dialog.message());void dialog.dismiss();});
  page.on('download',item=>downloads.push(item.url()));
  const frame=await show(page,{'index.html':hostilePage(evil,origin)}),results=await finished(frame);
  await wait(1000);
  if(process.env.STUDIO_REPORT)console.log(JSON.stringify({engine,version:browser.version(),results,hits,consoleHits}));
  expect(Object.keys(results).length).toBeGreaterThanOrEqual(20);
  for(const [name,result] of Object.entries(results))expect(result,name).toMatch(refused(name));
  // The console's own two cookies and nothing the page tried to add.
  expect((await context.cookies()).map(cookie=>cookie.name).sort()).toEqual(['console_session','readable']);
  expect(page.isClosed()).toBe(false);
  expect(hits).toEqual([]);
  expect(connections).toEqual([]);
  expect(consoleHits).toEqual([]);
  // The console's own navigation carried the cookie, once; nothing else asked for the frame.
  expect(frameCookies).toHaveLength(1);
  expect(frameCookies[0]).toContain(sessionCookie);
  expect(page.url()).toBe(origin+'/');
  expect(await page.locator('#own').innerText()).toBe('console');
  expect(context.pages()).toHaveLength(1);
  expect(dialogs).toEqual([]);
  expect(downloads).toEqual([]);
  expect(await frame.evaluate(()=>self.origin)).toBe('null');
  const accepted=await messages(page),errors=accepted.filter(item=>item.type==='error');
  expect(accepted.filter(item=>item.type==='picked')).toEqual([]);
  expect(errors.some(item=>item.message.includes('Blocked by the sandbox'))).toBe(true);
  expect(errors.length).toBeLessThanOrEqual(20);
 },60_000);

 it('a page cannot carry data out by navigating itself, in the console or opened directly',async()=>{
  const {page,context}=await open();
  for(const [name,code] of leavingPages){
   const id=await save({'index.html':leavingPage(evil,origin,code)});
   await load(page,id);
   await wait(500);
   expect(page.url(),name).toBe(origin+'/');
   const direct=await context.newPage();
   await direct.goto(origin+studioFramePath(id));
   await wait(300);
   expect(direct.url(),name).toBe(origin+studioFramePath(id));
   await direct.close();
   expect(hits,name).toEqual([]);
   expect(connections,name).toEqual([]);
   expect(consoleHits,name).toEqual([]);
  }
 },90_000);

 it('opened directly, the page is still sandboxed: no cookie, no API, no top navigation',async()=>{
  const {page,context}=await open(),id=await save({'index.html':hostilePage(evil,origin)});
  await page.goto(origin+studioFramePath(id));
  const shell=await page.evaluate(()=>{try{return self.origin+' '+document.cookie;}catch(error){return self.origin+' '+(error as Error).name;}});
  expect(shell).toBe('null SecurityError');
  const results=await finished(page.frames().find(frame=>frame.parentFrame()===page.mainFrame())!);
  await wait(500);
  for(const name of ['cookie','localStorage','parentDocument','topDocument','fetchApi','popup'])expect(results[name],name).toMatch(refused(name));
  expect(hits).toEqual([]);
  expect(consoleHits).toEqual([]);
  expect(page.url()).toBe(origin+studioFramePath(id));
  expect(context.pages()).toHaveLength(1);
 },60_000);

 it('another site cannot frame it, and without the session there is nothing to see',async()=>{
  const {page,context}=await open(),id=await save({'index.html':'<p id="inside">artifact</p><script>top.postMessage("inside","*")</script>'}),url=origin+studioFramePath(id);
  // Control: where it may be framed, the artifact's message arrives.
  await load(page,id);
  await until(async()=>page.evaluate(()=>(window as unknown as ConsoleWindow).log.some(item=>item.data==='inside')),'the artifact in the console');
  // The same browser with a cookie that would be sent across sites: the frame-ancestors rule alone must refuse it.
  await context.addCookies([{name:'console_session',value:sessionCookie.split('=')[1]!,url:origin,sameSite:'Lax'}]);
  await page.goto(evil.replace('localhost','127.0.0.1')+'/framer?'+encodeURIComponent(studioFramePath(id)));
  await wait(700);
  expect(frameCookies.some(cookie=>cookie.includes(sessionCookie))).toBe(true);
  expect(await page.evaluate(()=>(window as unknown as {seen:unknown[]}).seen)).toEqual([]);
  await context.clearCookies();
  expect((await page.goto(url))!.status()).toBe(401);
 },60_000);

 it('a page cannot move the tab along its history, in the console or opened directly',async()=>{
  const {page,context}=await open(),seen:Record<string,string>={};
  for(const code of historyWays){
   const id=await save({'index.html':historyPage(code)});
   for(const target of [origin+'/',origin+studioFramePath(id)]){
    // Pages before and after this one, so that every direction leads somewhere.
    const tab=await context.newPage();
    await tab.goto(origin+'/control');await tab.goto(target);await tab.goto(origin+'/control');await tab.goBack();
    if(target===origin+'/')await load(tab,id);
    await wait(700);
    expect(tab.url(),code).toBe(target);
    const inner=tab.frames().findLast(frame=>frame.parentFrame()!==null);
    seen[code]=await inner?.evaluate(()=>(window as unknown as {state?:string}).state).catch(()=>undefined)??'gone';
    await tab.close();
   }
  }
  expect(page.url()).toBe(origin+'/');
  if(process.env.STUDIO_REPORT)console.log(JSON.stringify({engine,history:seen}));
 },90_000);

 it('WebRTC: no packet leaves the frame, whatever window the artifact tries to get it from',async()=>{
  const {page}=await open(),port=stun.address().port,files=(code:string)=>({'index.html':rtcPage(port,code),'empty.js':''});
  // Control: each of these pages, unprotected, reaches the STUN recorder where the browser allows that way at all.
  const reached:string[]=[];
  for(const [name,code] of rtcWays){
   unprotected=rtcPage(port,code);forget();
   await page.goto(origin+'/control').catch(()=>undefined);
   for(let turn=0;turn<20&&!stunPackets.length;turn++)await wait(50);
   if(stunPackets.length)reached.push(name);
   await page.goto('about:blank');await wait(300);
  }
  expect(reached).toEqual(expect.arrayContaining(['directly','srcdoc','another document','innerHTML','document.write in pieces','an XML document','the markup itself']));
  await wait(1500);
  const leaked:string[]=[],states:Record<string,string>={};
  for(const [name,code] of rtcWays){
   forget();
   await page.goto(origin+'/');
   await load(page,await save(files(code)));
   await wait(900);
   if(stunPackets.length)leaked.push(name);
   // The page did run its way (a syntax error would prove nothing); only a rewritten document has no state left.
   const inner=page.frames().find(frame=>frame.parentFrame()?.parentFrame()===page.mainFrame());
   states[name]=await inner?.evaluate(()=>(window as unknown as {state?:string}).state).catch(()=>undefined)??'gone';
  }
  if(process.env.STUDIO_REPORT)console.log(JSON.stringify({engine,version:browser.version(),reached,states,leaked}));
  for(const [name,state] of Object.entries(states))expect(state,name).toMatch(/^(?:ran|refused:\w+)$/);
  expect({leaked,reached}).toMatchObject({leaked:[]});
 },180_000);

 /** Shows the ways in as few pages as possible, unprotected or in the frame; the states of the ones that ran. */
 const hint=async(page:Page,ways:readonly {way:(typeof hintWays)[number];url:string}[],framed:boolean)=>{
  const states:Record<string,string>={};
  for(const group of [ways.filter(({way})=>!way.alone),...ways.filter(({way})=>way.alone).map(item=>[item])]){
   const html=hintPage(group),together=group.length>1;
   if(framed){await page.goto(origin+'/');await load(page,await save({'index.html':html,'empty.js':''}));}
   else{unprotected=html;await page.goto(origin+'/control',{waitUntil:'commit'}).catch(()=>undefined);}
   await wait(together?2500:700);
   const inner=framed?page.frames().find(frame=>frame.parentFrame()?.parentFrame()===page.mainFrame()):page.mainFrame();
   if(framed&&together)expect(await inner!.evaluate(()=>document.getElementsByTagNameNS('http://www.w3.org/1999/xhtml','link').length)).toBe(0);
   const target=group.find(({way})=>way.click)?.way.click;
   if(target){await inner!.locator(target).hover({timeout:5000});await page.mouse.down();await wait(300);await page.mouse.up();await wait(700);}
   // A page that left (or is about to) may never answer.
   const read=inner?.evaluate(()=>(window as unknown as {states?:Record<string,string>}).states).catch(()=>undefined);
   Object.assign(states,await Promise.race([read,wait(1000)])??{});
  }
  return states;
 };
 const ranHintScripts=(states:Record<string,string>)=>{
  for(const way of ['createElement','createElement, dns-prefetch','innerHTML'])expect(states[way],way).toMatch(/^(?:ran|refused:\w+)$/);
 };
 /** What each engine is known to do with a hint on an unprotected page: without these the recorder proves nothing. */
 const hinting={
  chromium:{tcp:['preconnect','createElement','innerHTML','the page itself','a refresh'],names:['preconnect','dns-prefetch','createElement','createElement, dns-prefetch','innerHTML','the page itself','a refresh']},
  webkit:{tcp:['preconnect','createElement','innerHTML'],names:['preconnect','createElement','createElement, dns-prefetch','innerHTML']},
  // With unresolvable names, Firefox may coalesce or throttle dynamic preconnects. The DNS controls still establish both hint types,
  // including a dynamic insertion; dynamic preconnect has its own positive TCP control.
  firefox:{tcp:['preconnect','createElement','a link the reader clicks','a link in a closed shadow root the reader clicks'],names:['preconnect','dns-prefetch','createElement, dns-prefetch','an anchor, prefetch switched on']},
 } as const;

 it('connection hints: no TCP connection leaves the frame, whatever element or markup asks for one',async context=>{
  const hinted=await hintBrowser(engine);
  if(!hinted)return context.skip('no full '+engine+' here');
  // One listener per way: a connection says which way opened it, also when not a single byte follows.
  const reached=new Set<string>(),listeners:TcpServer[]=[];
  const ways=await Promise.all(hintWays.map(async way=>{
   const listener=createTcpServer(socket=>{reached.add(way.name);socket.on('error',()=>undefined);socket.destroy();});listeners.push(listener);
   await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',()=>resolve()));
   return {way,url:'http://localhost:'+(listener.address() as AddressInfo).port};
  }));
  try{
   const open_=await hint(await hinted.context.newPage(),ways,false),before=hinted.context.pages(),page=await hinted.context.newPage();
   for(const old of before)await old.close();
   await wait(1500);
   const control=[...reached];reached.clear();
   const states=await hint(page,ways,true);
   if(process.env.STUDIO_REPORT)console.log(JSON.stringify({engine,version:hinted.context.browser()?.version(),tcp:{control,leaked:[...reached],open:open_,states}},null,1));
   ranHintScripts(states);
   expect(control).toEqual(expect.arrayContaining([...hinting[engine].tcp]));
   expect([...reached]).toEqual([]);
  }finally{await hinted.close();for(const listener of listeners)listener.close();}
 },300_000);

 it('connection hints: no name is looked up for the frame',async context=>{
  const recorder=await nameRecorder(engine);
  if(!recorder){
   const why='nothing records the names '+engine+' looks up here (docs/artifacts.md)';
   if(process.env.STUDIO_REQUIRE_DNS==='1')throw new Error(why);
   return context.skip(why);
  }
  try{
   const url=(mark:string)=>hintWays.map((way,index)=>({way,url:'http://w'+index+'-'+mark+'.leak.test'}));
   const open_=await hint(await recorder.context.newPage(),url('control'),false),before=recorder.context.pages(),page=await recorder.context.newPage();
   for(const old of before)await old.close();
   const states=await hint(page,url('framed'),true);
   const names=await recorder.finish(),of=(mark:string)=>hintWays.filter((_way,index)=>names.includes('w'+index+'-'+mark+'.leak.test')).map(way=>way.name);
   if(process.env.STUDIO_REPORT)console.log(JSON.stringify({engine,recorder:recorder.kind,dns:{control:of('control'),leaked:of('framed'),open:open_,states}},null,1));
   ranHintScripts(states);
   expect(of('control')).toEqual(expect.arrayContaining([...hinting[engine].names]));
   expect(of('framed')).toEqual([]);
  }finally{await recorder.close();}
 },300_000);

 it('picks elements on request: text, tag, stable selector and place, at most 2 KB, and the page does not react to the click',async()=>{
  const {page}=await open(),clicked=(frame:Frame)=>frame.evaluate(()=>(window as unknown as {clicked?:number}).clicked);
  const frame=await show(page,{'index.html':'<style>body{margin:0}</style><main><p>첫째</p><p>둘째 <b>굵게</b></p><ul id="list"><li>a</li><li>b</li></ul><button onclick="window.clicked=(window.clicked||0)+1">누르기</button><div id="long" style="height:20px;overflow:hidden">'+'긴글"'.repeat(3000)+'</div></main>'});
  await frame.click('button');
  expect(await clicked(frame)).toBe(1);
  expect(await picks(page)).toEqual([]);
  await pickMode(page,frame,true);
  const wanted:[string,{text?:string;tag:string;selector:string}][]=[
   ['p:nth-of-type(1)',{text:'첫째',tag:'p',selector:'body > main > p:nth-of-type(1)'}],
   ['b',{text:'굵게',tag:'b',selector:'body > main > p:nth-of-type(2) > b'}],
   ['li:nth-of-type(2)',{text:'b',tag:'li',selector:'#list > li:nth-of-type(2)'}],
   ['button',{text:'누르기',tag:'button',selector:'body > main > button'}],
   ['#long',{tag:'div',selector:'#long'}],
  ];
  for(const [index,[target,selection]] of wanted.entries()){
   await wait(200);
   await frame.locator(target).click();
   const item=await until(async()=>(await picks(page))[index],'pick '+target);
   expect(item.selection).toMatchObject(selection);
   expect(studioBytes(JSON.stringify(item.selection))).toBeLessThanOrEqual(2048);
   const box=await frame.evaluate(selector=>{const found=document.querySelectorAll(selector),r=found[0]!.getBoundingClientRect();return {count:found.length,rect:{x:r.x,y:r.y,width:r.width,height:r.height}};},item.selection.selector);
   expect(box).toEqual({count:1,rect:item.rect});
  }
  expect(await clicked(frame)).toBe(1);
  // The artifact lies to the shell: what arrives still fits the protocol.
  await wait(200);
  await frame.evaluate(()=>parent.postMessage({studio:1,t:'picked',selection:{text:'"\u0001é'.repeat(99999),tag:{},selector:'\u0001'.repeat(99999)},rect:{x:Infinity,y:'1',width:1e99,height:NaN}},'*'));
  const lie=await until(async()=>(await picks(page))[wanted.length],'the forged pick');
  expect(studioBytes(JSON.stringify(lie.selection))).toBeLessThanOrEqual(2048);
  expect(lie.rect).toEqual({x:0,y:0,width:100_000,height:0});
  await pickMode(page,frame,false);
  await frame.click('button');
  expect(await clicked(frame)).toBe(2);
  // Everything the shell sent passed the contract's check.
  const sent=await page.evaluate(()=>(window as unknown as ConsoleWindow).log.filter(item=>item.mine).length);
  expect(await messages(page)).toHaveLength(sent);
 },60_000);

 it('an ordinary page works: its own files, deferred scripts, modules, links inside the page, size and errors',async()=>{
  const {page}=await open(),svg='<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
  const html='<!DOCTYPE html><html lang="ko"><head><link rel="preconnect" href="https://fonts.example"><LINK href="https://fonts.example/css?family=A&display=swap" rel="stylesheet" /><title>앱</title><link rel="stylesheet" href="../css/a.css"><script defer src="./late.js"></script><script src="early.js"></script><script type="module" src="m.js"></script></head>'
   +'<body class="app"><h1>제목</h1><img src="../logo.svg"><a href="#end">끝으로</a><a href="https://example.com/">밖으로</a><div style="height:900px"></div><p id="end">끝</p></body></html>';
  const view=await show(page,{'pages/index.html':html,'css/a.css':'h1{color:rgb(1,2,3);background:url("../logo.svg")}','logo.svg':svg,
   'pages/early.js':'window.steps=["early:"+(document.body===null)];const closing="</script>";','pages/late.js':'steps.push("late:"+!!document.querySelector("#end"));function globalFn(){return closing}','pages/m.js':'steps.push("module");'},'pages/index.html');
  const seen=await view.evaluate(()=>{
   const page=window as unknown as {steps:string[];globalFn():string},title=getComputedStyle(document.querySelector('h1')!);
   return {mode:document.compatMode,lang:document.documentElement.lang,cls:document.body.className,color:title.color,background:title.backgroundImage.slice(0,20),image:document.querySelector('img')!.naturalWidth,steps:[...page.steps].sort(),fn:page.globalFn()};
  });
  // The links that went away leave the page as it was built: the title in the head, the body's own children.
  expect(await view.evaluate(()=>[document.head.querySelector('title')?.textContent,document.querySelectorAll('link').length,document.body.firstElementChild?.localName,document.querySelectorAll('meta').length])).toEqual(['앱',0,'h1',0]);
  // Code that adds a stylesheet hears that it failed; what a page makes itself still loads, and a <link> in its HTML swallows nothing.
  expect(await view.evaluate(async source=>{
   const sheet=document.createElement('link') as HTMLLinkElement,failed=new Promise<string>(done=>{sheet.onload=()=>done('load');sheet.onerror=()=>done('error');});
   sheet.rel='stylesheet';sheet.href='https://fonts.example/css';document.head.append(sheet);
   const image=new Image(),drawn=new Promise<number>((done,fail)=>{image.onload=()=>done(image.naturalWidth);image.onerror=()=>fail(new Error('image'));});
   image.src=URL.createObjectURL(new Blob([source],{type:'image/svg+xml'}));
   const code=document.createElement('script'),ran=new Promise<unknown>((done,fail)=>{code.onload=()=>done((window as unknown as {seven:unknown}).seven);code.onerror=()=>fail(new Error('module'));});
   code.type='module';code.src=URL.createObjectURL(new Blob(['window.seven=7;export {}'],{type:'text/javascript'}));document.head.append(code);
   const box=document.createElement('div');box.innerHTML='<link rel="stylesheet" href="x.css"><p>a</p><p>b</p>';
   return {sheet:await failed,image:await drawn,module:await ran,children:[...box.children].map(item=>item.localName),fresh:document.createElementNS('http://www.w3.org/2000/svg','link').namespaceURI,plain:document.createElement('DIV').localName,parts:document.implementation.createDocument(null,'link').documentElement.localName};
  },svg)).toEqual({sheet:'error',image:10,module:7,children:['basefont','p','p'],fresh:'http://www.w3.org/2000/svg',plain:'div',parts:'link'});
  expect(seen).toEqual({mode:'CSS1Compat',lang:'ko',cls:'app',color:'rgb(1, 2, 3)',background:'url("data:image/svg+',image:10,steps:['early:true','late:true','module'],fn:'</script>'});
  // The page's own listeners see an ordinary click on a link, also one a script makes; `return false` keeps its meaning.
  expect(await view.evaluate(()=>{
   const link=document.querySelector<HTMLAnchorElement>('a[href="#end"]')!,seen:unknown[]=[],own=document.createElement('a'),host=document.createElement('div');
   document.addEventListener('click',event=>seen.push(event.defaultPrevented),{once:true});link.click();
   const there=scrollY>100;scrollTo(0,0);
   own.setAttribute('onclick','return false');own.href='#end';document.body.append(own);own.click();
   const stayed=scrollY===0;own.remove();
   const button=document.createElement('button');button.onclick=()=>seen.push('button');button.click();button.dispatchEvent(new MouseEvent('click'));
   const root=host.attachShadow({mode:'closed'});root.innerHTML='<b>x</b>';
   return {seen,there,stayed,root:root.childElementCount};
  })).toEqual({seen:[false,'button','button'],there:true,stayed:true,root:1});
  await view.click('a[href="#end"]');
  expect(await view.evaluate(()=>scrollY)).toBeGreaterThan(100);
  await view.evaluate(()=>scrollTo(0,0));
  await view.click('a[href^="https"]');
  await wait(200);
  expect(await view.evaluate(()=>document.title)).toBe('앱');
  const size=await until(async()=>(await messages(page)).filter(item=>item.type==='resize').at(-1),'resize');
  expect(size.height).toBeGreaterThan(900);
  // WebKit hides the message of an error in a page without an origin ("Script error.").
  await view.evaluate(()=>{const script=document.createElement('script');script.text='setTimeout(()=>{throw new Error("boom");})';document.body.append(script);});
  await until(async()=>(await messages(page)).some(item=>item.type==='error'&&(engine==='webkit'?/boom|script error/i:/boom/).test(item.message)),'the error');
 },60_000);
});
