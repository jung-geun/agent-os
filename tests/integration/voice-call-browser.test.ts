import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';

/*
 * The composer's voice call in the real agent chat (the ui-window-audit harness: real routes, components and stylesheets) in Chrome,
 * with a fake microphone that "speaks" for one second: an empty composer shows the round voice button instead of send, a press starts
 * a call that listens, sends the utterance as 16 kHz WAV to /voice/live/turn for this conversation, shows what it is doing and the
 * newest words, plays the answer and listens again; mute and the red end button work and the microphone is released. The ⌃ (or a long
 * press) opens the voice menu: voice message, spoken answers, call settings. A saved realtime engine without a key falls back to the
 * pipeline with a note. Screenshots of the composer (light and dark, narrow and wide) go to /tmp/agentos-composer-shots.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-composer-shots';
const chrome=await chromium.launch({channel:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']}).then(browser=>browser,()=>null);
const created='7a1b2c3d-1111-4222-8333-444455556666';
const liveStatus=(engine='pipeline')=>({
 settings:{engine,openaiModel:'gpt-realtime-2.1',openaiVoice:'marin',geminiModel:'gemini-2.5-flash-native-audio-latest',geminiVoice:'Kore',pipelineTts:'auto',pipelineVoice:'',vadSensitivity:'medium',pushToTalk:false,language:''},
 engines:{pipeline:{ok:true},'realtime-openai':{ok:false,reason:'OpenAI API 키 연결이 필요합니다.'},'realtime-gemini':{ok:false,reason:'Gemini API 키 연결이 필요합니다.'}},
 pipeline:{stt:['openai'],tts:'openai'},voices:{openai:['marin'],gemini:['Kore'],pipeline:['alloy']},mintsLeft:6,
});
// A short silent WAV (24 kHz mono) for each spoken sentence.
const wav=(()=>{const bytes=new Uint8Array(44+9600),view=new DataView(bytes.buffer);const text=(at:number,value:string)=>{for(let index=0;index<value.length;index++)bytes[at+index]=value.charCodeAt(index);};text(0,'RIFF');view.setUint32(4,36+9600,true);text(8,'WAVEfmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,24000,true);view.setUint32(28,48000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);text(36,'data');view.setUint32(40,9600,true);return Buffer.from(bytes).toString('base64');})();

describe.skipIf(chrome===null)('the composer voice call in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  await mkdir(shots,{recursive:true});
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:'/tmp/agentos-voice-call-vite',
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,options:{engine?:string}={}){
  const turns:Record<string,unknown>[]=[],errors:string[]=[];
  const page=await browser.newPage({viewport:{width,height:820},locale:'ko-KR',timezoneId:'Asia/Seoul'});
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
   const w=window as unknown as Record<string,unknown>;
   const stopped:string[]=[];w.__stopped=stopped;
   Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
    enumerateDevices:async()=>[{deviceId:'default',kind:'audioinput',label:'',groupId:'g'},{deviceId:'default',kind:'audiooutput',label:'',groupId:'g'}],
    addEventListener:()=>undefined,removeEventListener:()=>undefined,
    getUserMedia:async()=>{
     // One second of "speech" (a tone) after half a second, then silence, for the pipeline's voice detector.
     const context=new AudioContext(),tone=context.createOscillator(),gain=context.createGain(),out=context.createMediaStreamDestination();
     gain.gain.setValueAtTime(0,context.currentTime);gain.gain.setValueAtTime(0.3,context.currentTime+0.5);gain.gain.setValueAtTime(0,context.currentTime+1.5);
     tone.connect(gain);gain.connect(out);tone.start();
     for(const track of out.stream.getTracks()){const stop=track.stop.bind(track);track.stop=()=>{stopped.push(track.id);stop();};}
     return out.stream;
    },
   }});
  });
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const json=(value:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
   if(url.pathname==='/api/owner/session')return json({csrfToken:'csrf-test'});
   if(url.pathname==='/api/native-agent/voice/live')return json(liveStatus(options.engine));
   if(url.pathname==='/api/native-agent/voice/live/turn'){
    const body=request.postDataJSON() as Record<string,unknown>;turns.push(body);
    const lines=[{type:'transcript',text:'디스크 확인해 줘'},{type:'session',sessionId:body.sessionId??created,created:!body.sessionId},{type:'run',runId:'7a1b2c3d-1111-4222-8333-000000000002',steered:false},
     {type:'sentence',index:0,text:'디스크는 40% 사용 중입니다.'},{type:'audio',index:0,mimeType:'audio/wav',data:wav,backend:'openai'},{type:'final',state:'succeeded',text:'디스크는 40% 사용 중입니다.'}];
    return route.fulfill({status:200,contentType:'application/x-ndjson',body:lines.map(line=>JSON.stringify(line)).join('\n')+'\n'});
   }
   if(/^\/api\/native-agent\/sessions\/[^/]+\/voice$/.test(url.pathname))return json({enabled:false,backend:'openai'});
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return reply?json(reply.body):route.fulfill({status:404,contentType:'application/json',body:'{"error":{"code":"unmocked","message":"없음"}}'});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent('/task-console')}&width=${width-100}&height=780`);
  await page.waitForSelector('.chat-composer textarea',{timeout:20_000});
  await page.waitForFunction(()=>!(document.querySelector('.chat-model-button') as HTMLButtonElement|null)?.disabled);
  return {page,turns,errors};
 }
 /** Visible texts under `selector` below 4.5:1 against their background (opaque ancestors), as "ratio class text". */
 const lowContrast=(page:Page,selector:string)=>page.evaluate(selector=>{
  const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
  const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
  const background=(element:Element|null)=>{for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
  const found:string[]=[];
  for(const root of document.querySelectorAll(selector)){
   const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text||element.getClientRects().length===0||element.closest(':disabled,[aria-hidden="true"] svg'))continue;
    const fg=rgba(getComputedStyle(element).color),bg=background(element);
    const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
    const [x,y]=[lum(mix),lum(bg)].sort((p,q)=>q-p);
    const ratio=(x!+0.05)/(y!+0.05);
    if(ratio<4.5)found.push(ratio.toFixed(2)+' '+element.className+' '+text.slice(0,30));
   }
  }
  return found;
 },selector);
 const stopped=(page:Page)=>page.evaluate(()=>(window as unknown as {__stopped:string[]}).__stopped.length);

 it('an empty composer offers the voice call; typing brings the send button back',async()=>{
  const {page,errors}=await open(1200);
  const call=page.getByRole('button',{name:'음성 대화 시작'});
  expect(await call.isVisible()).toBe(true);
  expect(await page.locator('.chat-composer .chat-send').count()).toBe(0);
  await page.locator('.chat-composer textarea').fill('안녕');
  expect(await page.locator('.chat-composer .chat-send').isVisible()).toBe(true);
  expect(await call.count()).toBe(0);
  await page.locator('.chat-composer textarea').fill('');
  expect(await call.isVisible()).toBe(true);
  // No RunStatusStrip above the composer any more: the turns and tokens are beside the context ring.
  expect(await page.locator('.chat-run-status').count()).toBe(0);
  expect(await page.locator('.chat-ring-text').innerText()).toMatch(/^턴 \d+/);
  expect(await page.locator('.chat-ring').getAttribute('title')).toMatch(/컨텍스트 \d+%[\s\S]*턴 \d+/);
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('runs a call: listens, sends the utterance to this conversation, shows the words, speaks, listens again; mute and end',async()=>{
  const {page,turns,errors}=await open(1200);
  await page.getByRole('button',{name:'음성 대화 시작'}).click();
  const bar=page.getByRole('group',{name:'음성 대화'});
  await bar.waitFor();
  // The composer box is replaced by the call bar while the call lasts.
  expect(await page.locator('.chat-composer-box').count()).toBe(0);
  await page.locator('.chat-call-caption',{hasText:'디스크는 40% 사용 중입니다.'}).waitFor({timeout:15_000});
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({source:'pipeline',speak:true,audio:{mimeType:'audio/wav'}});
  // The conversation that is open receives it (recorded there like a typed message).
  expect(turns[0]!.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  const wav=Buffer.from((turns[0]!.audio as {data:string}).data,'base64');
  expect(wav.toString('latin1',0,4)).toBe('RIFF');
  expect(wav.readUInt32LE(24)).toBe(16000);
  await page.locator('.chat-call-bar[data-state="listening"]').waitFor({timeout:10_000});
  expect(await page.locator('.chat-call-state').innerText()).toBe('듣는 중');
  expect(await page.locator('.chat-call-wave i').count()).toBe(13);
  await page.screenshot({path:shots+'/call-light-1200.png',clip:await page.locator('.chat-composer').boundingBox().then(box=>({x:box!.x,y:box!.y-6,width:box!.width,height:box!.height+12}))});
  const mute=page.getByRole('button',{name:'음소거',exact:true});
  await mute.click();
  expect(await page.getByRole('button',{name:'음소거 해제'}).getAttribute('aria-pressed')).toBe('true');
  expect(await page.locator('.chat-call-state').innerText()).toBe('음소거됨');
  await page.getByRole('button',{name:'음성 대화 끝내기'}).click();
  await bar.waitFor({state:'detached'});
  expect(await page.locator('.chat-composer-box').count()).toBe(1);
  expect(await stopped(page)).toBeGreaterThanOrEqual(1);
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('the ⌃ and a long press open the voice menu: voice message, spoken answers, call settings',async()=>{
  const {page,errors}=await open(1200);
  await page.getByRole('button',{name:'음성 메뉴'}).click();
  const menu=page.getByRole('dialog',{name:'음성'});
  await menu.waitFor();
  expect(await menu.getByRole('button',{name:'음성 녹음'}).isVisible()).toBe(true);
  expect(await menu.getByRole('button',{name:'음성으로 답하기'}).isVisible()).toBe(true);
  const fit=await page.evaluate(()=>{const b=document.querySelector('.chat-call-more')!.getBoundingClientRect(),m=document.querySelector('.chat-voice-menu')!.getBoundingClientRect();return {above:m.bottom<=b.top+1,inside:m.left>=0&&m.right<=innerWidth&&m.top>=0};});
  expect(fit).toEqual({above:true,inside:true});
  await menu.getByRole('button',{name:/음성 대화 설정/}).click();
  await page.getByRole('dialog',{name:'라이브 음성 대화'}).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog',{name:'라이브 음성 대화'}).waitFor({state:'detached'});
  // A long press on the round button opens the menu instead of starting a call.
  const call=page.getByRole('button',{name:'음성 대화 시작'}),box=(await call.boundingBox())!;
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down();await page.waitForTimeout(800);await page.mouse.up();
  await menu.waitFor();
  expect(await page.locator('.chat-call-bar').count()).toBe(0);
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('a saved realtime engine without a key falls back to the pipeline and says so',async()=>{
  const {page,turns,errors}=await open(1200,{engine:'realtime-openai'});
  await page.getByRole('button',{name:'음성 대화 시작'}).click();
  await page.locator('.chat-call-note',{hasText:'OpenAI Realtime을(를) 쓸 수 없어 일반 엔진으로 연결합니다'}).waitFor();
  await page.locator('.chat-call-caption',{hasText:'디스크는 40%'}).waitFor({timeout:15_000});
  expect(turns[0]).toMatchObject({source:'pipeline'});
  await page.getByRole('button',{name:'음성 대화 끝내기'}).click();
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 for(const width of [420,1200])for(const scheme of ['light','dark'] as const)it(`composer screenshot ${scheme} ${width}px`,async()=>{
  const {page,errors}=await open(width);
  if(scheme==='dark')await page.evaluate(()=>document.querySelector('.agent-chat-frame')?.setAttribute('data-color-scheme','dark'));
  const composer=page.locator('.chat-composer');
  const shot=async(name:string)=>{const box=(await composer.boundingBox())!;await page.screenshot({path:`${shots}/${name}-${scheme}-${width}.png`,clip:{x:box.x,y:box.y-6,width:box.width,height:box.height+12}});};
  await shot('empty');
  expect(await lowContrast(page,'.chat-composer-status')).toEqual([]);
  await page.locator('.chat-composer textarea').fill('디스크 사용량 확인해 줘');
  await shot('typed');
  await page.locator('.chat-composer textarea').fill('');
  await page.getByRole('button',{name:'음성 메뉴'}).click();
  await page.locator('.chat-voice-menu').waitFor();
  await page.screenshot({path:`${shots}/menu-${scheme}-${width}.png`});
  expect(await lowContrast(page,'.chat-voice-menu')).toEqual([]);
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'음성 대화 시작'}).click();
  await page.locator('.chat-call-bar[data-state="listening"],.chat-call-bar[data-state="hearing"]').first().waitFor({timeout:10_000});
  await shot('call');
  expect(await lowContrast(page,'.chat-call-bar')).toEqual([]);
  // Nothing in the row sticks out of the window.
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await page.getByRole('button',{name:'음성 대화 끝내기'}).click();
  expect(errors).toEqual([]);
  await page.close();
 },60_000);
});
