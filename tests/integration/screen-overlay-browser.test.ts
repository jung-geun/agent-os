import {mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {SharedDesktopService} from '../../apps/control/src/shared-desktop.ts';
import {registerSharedDesktopRoutes} from '../../apps/control/src/shared-desktop-routes.ts';
import {ScreenOverlay,screenOverlayTools} from '../../apps/control/src/screen-overlay.ts';
import {registerScreenOverlayRoutes} from '../../apps/control/src/screen-overlay-routes.ts';

/*
 * The screen overlay end to end in real Chrome: the agent's screen_overlay tool call (real tool, real ScreenOverlay service, real
 * shared desktop routes and SSE) shows a circle and a text bubble in two browser screens at once and fades; an agent click shows a
 * cursor and ripple; Esc twice cancels the operating run through the existing cancel route; a person's input sends the pause signal.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-overlay-shots';
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
const guest='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a0c';
const runId='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a99';

describe.skipIf(chrome===null)('screen overlay in a real browser',()=>{
 let server:ViteDevServer,api:FastifyInstance,browser:Browser,base:string,overlay:ScreenOverlay,shared:SharedDesktopService;
 const contexts:BrowserContext[]=[],cancelled:string[]=[],humanSignals:number[]=[];
 const settings:Record<string,string>={};
 beforeAll(async()=>{
  browser=chrome!;mkdirSync(shots,{recursive:true});
  api=Fastify();
  api.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:'x',message:String(error)}}));
  shared=new SharedDesktopService({sql:async()=>[]} as never);
  const auth={ownerPrincipal:async()=>({id:'owner'}),requireOwnerMutation:async()=>({id:'owner'})} as never;
  registerSharedDesktopRoutes(api,{shared,auth});
  overlay=new ScreenOverlay(shared,{get:async name=>settings[name]});
  overlay.onHumanInput(signal=>humanSignals.push(signal.at));
  registerScreenOverlayRoutes(api,{overlay,auth});
  api.get('/api/owner/session',async()=>({csrfToken:'t'}));
  api.get('/api/shell/session',async()=>({csrfToken:'t'}));
  api.post('/api/native-agent/runs/:id/cancel',async request=>{cancelled.push((request.params as {id:string}).id);return {runId,state:'cancelled'};});
  await api.listen({host:'127.0.0.1',port:0});
  const apiPort=(api.server.address() as {port:number}).port;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false,proxy:{'/api':'http://127.0.0.1:'+apiPort}},
   plugins:[{name:'overlay-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/screen-overlay-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await api?.close();await shared?.close();await browser?.close();});

 async function open(width=1100,height=900):Promise<Page>{
  const context=await browser.newContext({viewport:{width,height}});contexts.push(context);
  const page=await context.newPage();await page.goto(base);
  await page.locator('.screen-overlay-layer').first().waitFor({state:'attached'});
  // The bus connection is up once a peer is registered.
  await expect.poll(()=>shared.presence().length).toBeGreaterThan(0);
  return page;
 }
 const tool=()=>screenOverlayTools(overlay,{runId,sessionId:'s',role:'main',authority:()=>({requester:null,taintedBy:undefined}),afterRun:()=>undefined})[0]!;
 const call=(args:Record<string,unknown>)=>tool().execute('call',args as never,undefined as never);

 it('draws a circle and a text bubble on two screens at once and fades them',async()=>{
  const a=await open(),b=await open();
  await expect.poll(()=>shared.presence().length).toBe(2);
  const result=await call({target:'screen',width:1280,height:720,ttlSec:2,shapes:[{type:'circle',x:240,y:70,r:40},{type:'text',x:300,y:140,text:'여기를 누르세요'},{type:'arrow',x:600,y:300,x2:260,y2:110}]});
  expect(JSON.stringify(result.content)).toContain('3개');
  for(const page of [a,b]){
   await page.locator('#screen-view .screen-overlay-draw circle.screen-overlay-stroke').waitFor();
   await expect(page.locator('#screen-view .screen-overlay-bubble').textContent()).resolves.toBe('여기를 누르세요');
   // The circle sits over the white box of the picture (x 240/1280, y 70/720 of the image).
   const box=await page.locator('#screen-view img').boundingBox(),dot=await page.locator('#screen-view circle.screen-overlay-stroke').boundingBox();
   expect(Math.abs(dot!.x+dot!.width/2-(box!.x+box!.width*240/1280))).toBeLessThan(3);
   expect(Math.abs(dot!.y+dot!.height/2-(box!.y+box!.height*70/720))).toBeLessThan(3);
   await expect(page.locator('#guest-view .screen-overlay-draw').count()).resolves.toBe(0);
  }
  await a.screenshot({path:shots+'/01-desktop-draw.png'});
  for(const page of [a,b])await page.locator('#screen-view .screen-overlay-draw').waitFor({state:'detached',timeout:6000});
  // A pinned drawing stays, then clear removes it.
  await call({target:'computer',computerId:guest,width:1280,height:800,pin:true,shapes:[{type:'rect',x:100,y:100,w:200,h:80,label:'여기'},{type:'point',x:400,y:400}]});
  await a.locator('#guest-view .screen-overlay-draw').waitFor();
  await a.waitForTimeout(2500);
  expect(await a.locator('#guest-view .screen-overlay-draw').count()).toBe(1);
  await call({target:'computer',clear:true});
  await a.locator('#guest-view .screen-overlay-draw').waitFor({state:'detached'});
  // A late connection still sees what is pinned.
  await call({target:'screen',width:1280,height:720,pin:true,shapes:[{type:'text',x:900,y:600,text:'고정 안내'}]});
  const late=await open();
  await late.locator('#screen-view .screen-overlay-bubble').waitFor();
  await call({target:'screen',clear:true});
  await expect.poll(()=>a.locator('#screen-view .screen-overlay-draw').count()).toBe(0);
 },60000);

 it('marks an agent click with a cursor and ripple, and respects the owner switch',async()=>{
  const page=await open();
  const click=overlay.observeScreen(()=>({kind:'native',id:runId}),async(_invocation:unknown,_input:unknown)=>({receipt:{action:'click'},frame:{width:1280,height:720}}));
  await click({},{action:'click',x:320,y:90});
  await page.locator('#screen-view .screen-overlay-ripple').waitFor();
  const box=await page.locator('#screen-view img').boundingBox(),cursor=await page.locator('#screen-view .screen-overlay-cursor').boundingBox();
  expect(Math.abs(cursor!.x-(box!.x+box!.width*320/1280))).toBeLessThan(4);
  // The agent is operating: the stop control shows.
  await page.locator('#screen-view .screen-overlay-bar button').waitFor();
  await page.screenshot({path:shots+'/02-desktop-click-and-stop.png'});
  await page.locator('#screen-view .screen-overlay-act').waitFor({state:'detached',timeout:5000});
  settings['computer-overlay.json']=JSON.stringify({enabled:false});
  const off=await call({target:'screen',width:1280,height:720,shapes:[{type:'point',x:10,y:10}]});
  expect(JSON.stringify(off.content)).toContain('꺼져');
  delete settings['computer-overlay.json'];
 },30000);

 it('cancels the operating run with Esc twice and with the stop button',async()=>{
  const page=await open();
  cancelled.length=0;
  await overlay.act({target:'screen',action:'move',x:50,y:50,run:{kind:'native',id:runId}});
  await page.locator('#screen-view .screen-overlay-bar').waitFor();
  await page.keyboard.press('Escape');
  await expect(page.locator('#screen-view .screen-overlay-bar [role=status]').textContent()).resolves.toContain('Esc를 한 번 더');
  expect(cancelled).toEqual([]);
  await page.keyboard.press('Escape');
  await expect.poll(()=>cancelled).toEqual([runId]);
  await expect(page.locator('#screen-view .screen-overlay-bar [role=status]').textContent()).resolves.toContain('정지했습니다');
  // Two Escapes far apart do not stop.
  cancelled.length=0;
  await overlay.act({target:'screen',action:'move',x:60,y:60,run:{kind:'native',id:runId}});
  await page.locator('#screen-view .screen-overlay-bar button').waitFor();
  await page.keyboard.press('Escape');await page.waitForTimeout(1300);await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  expect(cancelled).toEqual([]);
  await page.locator('#screen-view .screen-overlay-bar button').click();
  await expect.poll(()=>cancelled).toEqual([runId]);
 },30000);

 it('sends the human-input pause signal to the other screens and in-process listeners',async()=>{
  const a=await open(),b=await open();
  await overlay.act({target:'computer',computerId:guest,action:'click',x:100,y:100,run:{kind:'native',id:runId}});
  await a.locator('#guest-view .screen-overlay-bar').waitFor();
  humanSignals.length=0;
  await a.locator('#guest-view .guest-computer-surface').click({position:{x:30,y:30}});
  await expect.poll(()=>humanSignals.length).toBe(1);
  expect(overlay.humanPaused('computer',guest)).toBe(true);
  await b.locator('#guest-view .screen-overlay-bar [role=status]').filter({hasText:'일시정지'}).waitFor();
  await b.screenshot({path:shots+'/03-human-input-paused.png'});
 },30000);

 it('stays inside a phone-width viewer',async()=>{
  const page=await open(390,800);
  await call({target:'screen',width:1280,height:720,pin:true,shapes:[{type:'circle',x:1200,y:690,r:40},{type:'text',x:1250,y:700,text:'오른쪽 아래 끝에 있는 긴 안내 문구입니다. 화면 밖으로 나가면 안 됩니다.'},{type:'text',x:5,y:5,text:'왼쪽 위'}]});
  await overlay.act({target:'screen',action:'click',x:1270,y:710,run:{kind:'native',id:runId}});
  await page.locator('#screen-view .screen-overlay-bar button').waitFor();
  const frame=await page.locator('#screen-view .agent-screen-image').boundingBox();
  for(const selector of ['.screen-overlay-bubble','.screen-overlay-bar','.screen-overlay-bar button']){
   for(const handle of await page.locator('#screen-view '+selector).all()){
    const rect=(await handle.boundingBox())!;
    expect(rect.x).toBeGreaterThanOrEqual(frame!.x-1);expect(rect.x+rect.width).toBeLessThanOrEqual(frame!.x+frame!.width+1);
    expect(rect.y).toBeGreaterThanOrEqual(frame!.y-1);expect(rect.y+rect.height).toBeLessThanOrEqual(frame!.y+frame!.height+1);
   }
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:shots+'/04-mobile.png'});
  await call({target:'screen',clear:true});
 },30000);
});
