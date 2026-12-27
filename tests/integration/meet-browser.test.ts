import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

const root=fileURLToPath(new URL('../..',import.meta.url));
const browser=await chromium.launch({channel:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']}).catch(()=>null);
describe.skipIf(!browser)('tarsus-meet fake browser streams',()=>{
 let vite:ViteDevServer,address:string;
 beforeAll(async()=>{
  vite=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},publicDir:'apps/web/public',plugins:[{name:'tarsus-meet',configureServer(server){server.middlewares.use(async(req,res,next)=>{
   if(req.url!=='/')return next();
   res.setHeader('content-type','text/html').end(await server.transformIndexHtml('/','<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/meet-browser-entry.tsx"></script></body></html>'));
  });}}]});
  await vite.listen();address='http://127.0.0.1:'+vite.config.server.port;
 },60_000);
 afterAll(async()=>{await vite?.close();await browser?.close();});
 async function open(options:{silent?:boolean;width?:number;context?:Awaited<ReturnType<Browser['newContext']>>}={}){
  const context=options.context??await browser!.newContext({viewport:{width:options.width??320,height:800},colorScheme:'dark'});
  const page=await context.newPage(),requests:{operation:string;body:Record<string,unknown>}[]=[];
  await page.route('**/api/**',async route=>{
   const operation=route.request().url().split('/').at(-1)!;
   const body=route.request().postDataJSON()??{};requests.push({operation,body});
   const json=operation==='session'?{csrfToken:'fake'}:operation==='listen'?{id:'fake-session'}:operation==='chunk'?{line:{id:String(requests.length),source:body.source,text:body.source==='tab'?'가짜 탭':'가짜 마이크',at:Date.now()}}:{ok:true};
   await route.fulfill({json});
  });
  await page.addInitScript(({silent})=>{
   const test={picker:0,mic:0,tracks:[] as MediaStreamTrack[],tab:null as MediaStreamTrack|null};
   Object.assign(window,{meetFake:test});
   const sound=(frequency:number)=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.frequency.value=frequency;osc.connect(dest);osc.start();const track=dest.stream.getAudioTracks()[0]!;test.tracks.push(track);return track;};
   Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getDisplayMedia:async()=>{
    test.picker++;
    const canvas=document.createElement('canvas'),video=canvas.captureStream().getVideoTracks()[0]!;
    video.getSettings=()=>({displaySurface:'browser'});test.tab=video;test.tracks.push(video);
    return new MediaStream(silent?[video]:[video,sound(400)]);
   },getUserMedia:async()=>{test.mic++;return new MediaStream([sound(800)]);}}});
  },{silent:!!options.silent});
  await page.goto(address);return {page,requests,context};
 }
 const start=async(page:Page)=>{await page.getByRole('checkbox').check();await page.getByRole('button',{name:'함께 듣기 시작'}).click();};
 const count=(page:Page)=>page.evaluate(()=>Reflect.get(window,'meetFake').picker as number);
 const allStopped=(page:Page)=>page.evaluate(()=>Reflect.get(window,'meetFake').tracks.every((track:MediaStreamTrack)=>track.readyState==='ended') as boolean);
 it('requires consent, labels both sources, and releases all tracks on share ended',async()=>{
  const {page,requests,context}=await open();
  try{
   expect(await page.getByRole('button',{name:'함께 듣기 시작'}).isDisabled()).toBe(true);expect(await count(page)).toBe(0);
   await start(page);await page.getByText('듣는 중',{exact:true}).waitFor();
   await page.getByText('가짜 탭',{exact:false}).waitFor();await page.getByText('가짜 마이크',{exact:false}).waitFor();
   expect(new Set(requests.filter(x=>x.operation==='chunk').map(x=>x.body.source))).toEqual(new Set(['tab','mic']));
   await page.evaluate(()=>Reflect.get(window,'meetFake').tab.dispatchEvent(new Event('ended')));
   await page.getByText('공유가 끝나 듣기를 멈췄습니다.').waitFor();expect(await allStopped(page)).toBe(true);
   await viWait(()=>requests.some(x=>x.operation==='stop'));
  }finally{await context.close();}
 },25_000);
 it('does not open the microphone or start a lease when tab audio is missing',async()=>{
  const {page,requests,context}=await open({silent:true});
  try{await start(page);await page.getByRole('alert').filter({hasText:'탭 소리가 공유되지 않았습니다'}).waitFor();expect(requests).toEqual([]);expect(await allStopped(page)).toBe(true);}finally{await context.close();}
 },15_000);
 it('locks a second tab out and releases tracks on the Stop button',async()=>{
  const {page,context}=await open({width:1600});
  try{
   await start(page);await page.getByText('듣는 중',{exact:true}).waitFor();
   const second=await open({context});await start(second.page);await second.page.getByRole('alert').filter({hasText:'다른 AgentOS 탭'}).waitFor();expect(await count(second.page)).toBe(0);
   await page.getByRole('button',{name:'듣기 중지'}).click();expect(await allStopped(page)).toBe(true);
  }finally{await context.close();}
 },20_000);
 it('stops on network loss and never restarts when the network comes back',async()=>{
  const {page,context}=await open();
  try{
   await start(page);await page.getByText('듣는 중',{exact:true}).waitFor();
   await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
   await page.getByRole('alert').filter({hasText:'연결이 끊겨 듣기를 멈췄습니다'}).waitFor();expect(await allStopped(page)).toBe(true);
   await page.evaluate(()=>window.dispatchEvent(new Event('online')));
   expect(await count(page)).toBe(1);
   expect(await page.getByRole('button',{name:'함께 듣기 시작'}).isDisabled()).toBe(true);
  }finally{await context.close();}
 },15_000);
});
async function viWait(check:()=>boolean){for(let i=0;i<20&&!check();i++)await new Promise(resolve=>setTimeout(resolve,25));expect(check()).toBe(true);}
