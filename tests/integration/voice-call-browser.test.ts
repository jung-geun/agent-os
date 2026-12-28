import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';

/*
 * The composer's voice call in the real agent chat (the ui-window-audit harness: real routes, components and stylesheets) in Chrome,
 * with a fake microphone that "speaks" for one second: an empty composer shows the round voice button instead of send, a press starts
 * a call that listens, sends the utterance as 16 kHz WAV to /voice/live/turn for the pinned main conversation, shows what it is doing and the
 * newest words, plays the answer and listens again; mute and the red end button work and the microphone is released. The + menu holds the
 * voice items: voice message, spoken answers, call settings (there is no ⌃ beside the round button). A saved realtime engine without a key falls back to the
 * pipeline with a note. Screenshots of the composer (light and dark, narrow and wide) go to /tmp/agentos-composer-shots2.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-composer-shots2';
const chrome=await chromium.launch({channel:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required']}):null);
const created='7a1b2c3d-1111-4222-8333-444455556666';
interface ServerSpeech {stt:string[];tts:string|null;reason?:string}
const liveStatus=(engine='pipeline',speech:ServerSpeech={stt:['openai'],tts:'openai'})=>({
 settings:{engine,openaiModel:'gpt-realtime-2.1',openaiVoice:'marin',geminiModel:'gemini-2.5-flash-native-audio-latest',geminiVoice:'Kore',pipelineTts:'auto',pipelineVoice:'',vadSensitivity:'medium',pushToTalk:false,language:''},
 engines:{pipeline:speech.reason?{ok:false,reason:speech.reason}:{ok:true},'realtime-openai':{ok:false,reason:'OpenAI API 키 연결이 필요합니다.'},'realtime-gemini':{ok:false,reason:'Gemini API 키 연결이 필요합니다.'}},
 pipeline:{stt:speech.stt,tts:speech.tts},voices:{openai:['marin'],gemini:['Kore'],pipeline:['alloy']},mintsLeft:6,
});
// A short silent WAV (24 kHz mono) for each spoken sentence.
const wav=(()=>{const bytes=new Uint8Array(44+9600),view=new DataView(bytes.buffer);const text=(at:number,value:string)=>{for(let index=0;index<value.length;index++)bytes[at+index]=value.charCodeAt(index);};text(0,'RIFF');view.setUint32(4,36+9600,true);text(8,'WAVEfmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,24000,true);view.setUint32(28,48000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);text(36,'data');view.setUint32(40,9600,true);return Buffer.from(bytes).toString('base64');})();

describe.skipIf(chrome===null)('the composer voice call in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  await mkdir(shots,{recursive:true});
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-voice-call-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,options:{engine?:string;speech?:ServerSpeech;/** The browser's own recognition and voice: a fake one, or none. */browser?:'fake'|'none'}={}){
  const turns:Record<string,unknown>[]=[],errors:string[]=[],replies:boolean[]=[],timings:{id:string;turns:Record<string,unknown>[]}[]=[];
  let mainOpened=false;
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
  if(options.browser)await page.addInitScript(kind=>{
   const w=window as unknown as Record<string,unknown>,heard:unknown[]=[];w.__recognitions=heard;w.__micOpened=0;
   const media=navigator.mediaDevices as unknown as {getUserMedia(...args:unknown[]):Promise<unknown>},open=media.getUserMedia;
   media.getUserMedia=(...args)=>{w.__micOpened=Number(w.__micOpened)+1;return open(...args);};
   class Recognition{
    started=false;onresult:((event:unknown)=>void)|null=null;onend:(()=>void)|null=null;
    constructor(){heard.push(this);}
    start(){this.started=true;}stop(){this.started=false;this.onend?.();}abort(){this.stop();}
    say(text:string){this.onresult?.({resultIndex:0,results:[Object.assign([{transcript:text}],{isFinal:true})]});}
   }
   for(const name of ['SpeechRecognition','webkitSpeechRecognition'])Object.defineProperty(window,name,{configurable:true,value:kind==='fake'?Recognition:undefined});
   if(kind==='none')Object.defineProperty(window,'speechSynthesis',{configurable:true,value:undefined});
  },options.browser);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const json=(value:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
   if(url.pathname==='/api/owner/session')return json({csrfToken:'csrf-test'});
   if(url.pathname==='/api/native-agent/voice/live')return json(liveStatus(options.engine,options.speech));
   if(url.pathname==='/api/native-agent/voice/live/main'){mainOpened=true;return json({id:created});}
   if(url.pathname==='/api/native-agent/voice/live/updates')return json({after:0,items:[]});
   if(url.pathname==='/api/native-agent/voice/live/timing'){if(method==='GET')return json({calls:timings.map(item=>({...item,endedAt:'2026-12-27T09:00:00.000Z'}))});timings.push(request.postDataJSON() as (typeof timings)[number]);return json({ok:true});}
   if(url.pathname==='/api/native-agent/voice/live/turn'){
    const body=request.postDataJSON() as Record<string,unknown>;turns.push(body);
    const lines=[{type:'transcript',text:'디스크 확인해 줘'},{type:'session',sessionId:body.sessionId??created,created:!body.sessionId},{type:'run',runId:'7a1b2c3d-1111-4222-8333-000000000002',steered:false},
     {type:'sentence',index:0,text:'디스크는 40% 사용 중입니다.'},{type:'voice',model:'gpt-4o-mini-tts',voice:'alloy',sampleRate:24000},{type:'audio',index:0,mimeType:'audio/wav',data:wav,backend:'openai'},{type:'final',state:'succeeded',text:'디스크는 40% 사용 중입니다.'}];
    return route.fulfill({status:200,contentType:'application/x-ndjson',body:lines.map(line=>JSON.stringify(line)).join('\n')+'\n'});
   }
   if(/^\/api\/native-agent\/sessions\/[^/]+\/voice$/.test(url.pathname)){
    if(method==='PUT'){const body=request.postDataJSON() as {enabled:boolean};replies.push(body.enabled);return json({enabled:body.enabled,backend:'openai'});}
    return json({enabled:replies.at(-1)??false,backend:'openai'});
   }
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   if(mainOpened&&method==='GET'&&url.pathname.startsWith('/api/native-agent/sessions')){
    const detail=answer('GET','/api/native-agent/sessions/'+created,new URLSearchParams())?.body as {session:Record<string,unknown>};
    const main={...detail.session,id:created,title:'메인',pinnedAt:'2026-12-27T00:00:00.000Z'};
    if(url.pathname==='/api/native-agent/sessions/'+created)return json({session:main,runs:[],events:[],lastSeq:0,truncated:false});
    if(url.pathname==='/api/native-agent/sessions'&&reply){
     const list=reply.body as {items:unknown[]};return json({...list,items:[{...main,role:'main',lastState:null,preview:''},...list.items]});
    }
   }
   return reply?json(reply.body):route.fulfill({status:404,contentType:'application/json',body:'{"error":{"code":"unmocked","message":"없음"}}'});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent('/task-console')}&width=${width-100}&height=780`);
  await page.waitForSelector('.chat-composer textarea',{timeout:20_000});
  await page.waitForFunction(()=>!(document.querySelector('.chat-model-button') as HTMLButtonElement|null)?.disabled);
  return {page,turns,errors,replies,timings};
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

 it('runs a call in the main conversation, keeps the composer visible, speaks, and releases the mic on hangup',async()=>{
  const {page,turns,errors}=await open(1200);
  await page.getByRole('button',{name:'음성 대화 시작'}).click();
  const bar=page.getByRole('group',{name:'음성 대화'});
  await bar.waitFor();
  // The composer stays usable while the call lasts, also while the main conversation loads.
  expect(await page.locator('.chat-composer-box').count()).toBe(1);
  await page.locator('.chat-call-caption',{hasText:'디스크는 40% 사용 중입니다.'}).waitFor({timeout:15_000});
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({source:'pipeline',speak:true,audio:{mimeType:'audio/wav'}});
  // The pinned main conversation receives it regardless of which conversation opened the call.
  expect(turns[0]!.sessionId).toBe(created);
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

 it('the + menu holds attach and the voice items; the round button is alone, small and inside the box',async()=>{
  const {page,errors,replies}=await open(1200);
  // No ⌃ next to the round voice button, which is smaller than the old 34px and sits inside the input box with room around it.
  expect(await page.locator('.chat-call-more,.chat-call-group,[aria-label="음성 메뉴"]').count()).toBe(0);
  const size=await page.evaluate(()=>{const b=document.querySelector('.chat-call')!.getBoundingClientRect(),box=document.querySelector('.chat-composer-box')!.getBoundingClientRect();return {w:b.width,h:b.height,top:b.top-box.top,bottom:box.bottom-b.bottom,right:box.right-b.right};});
  expect(size.w).toBeLessThanOrEqual(34);expect(size.w).toBeGreaterThanOrEqual(30);expect(size.h).toBe(size.w);
  expect(size.top).toBeGreaterThanOrEqual(6);expect(size.bottom).toBeGreaterThanOrEqual(6);expect(size.right).toBeGreaterThanOrEqual(6);
  const plus=page.getByRole('button',{name:'첨부·음성 메뉴'}),menu=page.getByRole('menu',{name:'첨부·음성'});
  expect(await plus.getAttribute('title')).toBeTruthy();
  await plus.click();
  await menu.waitFor();
  // The menu is attached to the + button (left edges aligned, above it, inside the window) and the button's tooltip is gone while it is open.
  const fit=await page.evaluate(()=>{const b=document.querySelector('.chat-composer-icon')!.getBoundingClientRect(),m=document.querySelector('.chat-plus-menu')!.getBoundingClientRect();return {above:m.bottom<=b.top+1,gap:b.top-m.bottom,aligned:Math.abs(m.left-b.left)<=1,inside:m.left>=0&&m.right<=innerWidth&&m.top>=0};});
  expect(fit).toMatchObject({above:true,aligned:true,inside:true});
  expect(fit.gap).toBeLessThanOrEqual(12);
  expect(await plus.getAttribute('title')).toBeNull();
  expect(await plus.getAttribute('aria-expanded')).toBe('true');
  for(const name of ['사진·파일 첨부','음성 메시지 녹음','음성으로 답하기','음성 대화 설정'])expect(await menu.getByRole(name==='음성으로 답하기'?'menuitemcheckbox':'menuitem',{name}).isVisible()).toBe(true);
  // The spoken-answers row shows and flips its state.
  const spoken=menu.getByRole('menuitemcheckbox',{name:'음성으로 답하기'});
  expect(await spoken.getAttribute('aria-checked')).toBe('false');
  expect(await spoken.innerText()).toContain('꺼짐');
  await spoken.click();
  await page.waitForFunction(()=>document.querySelector('.chat-plus-menu [role="menuitemcheckbox"]')?.getAttribute('aria-checked')==='true');
  expect(replies).toEqual([true]);
  expect(await spoken.innerText()).toContain('켜짐');
  // The call settings open the live voice panel and Esc returns to the + button.
  await menu.getByRole('menuitem',{name:'음성 대화 설정'}).click();
  await page.getByRole('dialog',{name:'라이브 음성 대화'}).waitFor();
  expect(await menu.isVisible()).toBe(false);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog',{name:'라이브 음성 대화'}).waitFor({state:'detached'});
  // Focus goes back in the frame after the dialog is gone.
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='첨부·음성 메뉴',undefined,{timeout:10_000});
  expect(await page.locator('.chat-call-bar').count()).toBe(0);
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('the + menu sits on its button at 420, 760, 1200 and 1600px without covering anything it should not',async()=>{
  for(const width of [420,760,1200,1600]){
   const {page,errors}=await open(width);
   // The row height of the model picker is the reference for the + menu.
   await page.locator('.chat-model-button').click();
   await page.waitForSelector('.chat-model-picker li button');
   const reference=await page.$eval('.chat-model-picker li button',e=>e.getBoundingClientRect().height);
   await page.keyboard.press('Escape');
   await page.getByRole('button',{name:'첨부·음성 메뉴'}).click();
   await page.getByRole('menu',{name:'첨부·음성'}).waitFor();
   const m=await page.evaluate(()=>{const b=document.querySelector('.chat-composer-icon')!.getBoundingClientRect(),menu=document.querySelector('.chat-plus-menu')!.getBoundingClientRect();
    const rows=[...document.querySelectorAll('.chat-plus-menu [role^="menuitem"]')].map(item=>{const r=item.getBoundingClientRect(),label=item.querySelector('span')!;return {h:r.height,wraps:label.scrollWidth>label.clientWidth+1,out:r.left<menu.left-0.5||r.right>menu.right+0.5};});
    const model=document.querySelector('.chat-model-button')!.getBoundingClientRect();
    return {gap:b.top-menu.bottom,dx:menu.left-b.left,inside:menu.left>=0&&menu.right<=innerWidth&&menu.top>=0&&menu.bottom<=innerHeight,rows,tooltip:document.querySelector('.chat-composer-icon')!.hasAttribute('title'),
     coversStatus:menu.bottom>model.top&&menu.right>model.left&&menu.left<model.right};});
   expect(m.inside).toBe(true);
   expect(m.gap).toBeGreaterThanOrEqual(0);expect(m.gap).toBeLessThanOrEqual(12);
   expect(m.dx).toBeLessThanOrEqual(1);expect(m.dx).toBeGreaterThanOrEqual(-1);
   expect(m.tooltip).toBe(false);
   expect(m.coversStatus).toBe(false);
   for(const row of m.rows){expect(Math.abs(row.h-reference)).toBeLessThanOrEqual(1);expect(row.wraps).toBe(false);expect(row.out).toBe(false);}
   expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
   expect(errors).toEqual([]);
   await page.close();
  }
 },90_000);

 it('the + menu works from the keyboard: Enter/Space open, arrows move, Esc closes and gives the focus back',async()=>{
  const {page,errors}=await open(1200);
  const menu=page.getByRole('menu',{name:'첨부·음성'}),plus=page.getByRole('button',{name:'첨부·음성 메뉴'});
  const focused=()=>page.evaluate(()=>document.activeElement?.getAttribute('aria-label'));
  for(const key of ['Enter','Space']){
   await plus.focus();
   await page.keyboard.press(key);
   await menu.waitFor();
   await page.waitForFunction(()=>document.querySelector('.chat-plus-menu')!.contains(document.activeElement));
   expect([key,await focused()]).toEqual([key,'사진·파일 첨부']);
   await page.keyboard.press('ArrowDown');expect(await focused()).toBe('음성 메시지 녹음');
   await page.keyboard.press('ArrowDown');expect(await focused()).toBe('음성으로 답하기');
   await page.keyboard.press('ArrowDown');expect(await focused()).toBe('음성 대화 설정');
   await page.keyboard.press('ArrowDown');expect(await focused()).toBe('사진·파일 첨부');
   await page.keyboard.press('ArrowUp');expect(await focused()).toBe('음성 대화 설정');
   await page.keyboard.press('Home');expect(await focused()).toBe('사진·파일 첨부');
   await page.keyboard.press('End');expect(await focused()).toBe('음성 대화 설정');
   await page.keyboard.press('Escape');
   await menu.waitFor({state:'hidden'});
   expect(await focused()).toBe('첨부·음성 메뉴');
  }
  // Enter on "사진·파일 첨부" opens the file chooser.
  await plus.focus();await page.keyboard.press('Enter');await menu.waitFor();
  await page.waitForFunction(()=>document.querySelector('.chat-plus-menu')!.contains(document.activeElement));
  const chooser=page.waitForEvent('filechooser');
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  expect(await chooser).toBeTruthy();
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('records a voice message from the + menu and attaches it',async()=>{
  const {page,errors}=await open(1200);
  await page.getByRole('button',{name:'첨부·음성 메뉴'}).click();
  const menu=page.getByRole('menu',{name:'첨부·음성'});
  await menu.getByRole('menuitem',{name:'음성 메시지 녹음'}).click();
  // The menu closes and the recording bar takes over.
  await page.getByRole('group',{name:'음성 녹음 중'}).waitFor({timeout:10_000});
  expect(await menu.isVisible()).toBe(false);
  await page.waitForTimeout(1500);
  await page.locator('.chat-voice-done').click();
  await page.locator('.chat-attach-card').first().waitFor({timeout:10_000});
  expect(await page.locator('.chat-attach-card').count()).toBeGreaterThanOrEqual(1);
  expect(await stopped(page)).toBeGreaterThanOrEqual(1);
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('the bottom row: the model button and the permission mode look alike (no background, same height and size)',async()=>{
  for(const width of [420,1200]){
   const {page,errors}=await open(width);
   await page.locator('.perm-mode-chip:not([disabled])').waitFor();
   const look=await page.evaluate(()=>{const read=(selector:string)=>{const e=document.querySelector(selector)!,c=getComputedStyle(e),b=e.getBoundingClientRect(),v=e.querySelector('svg')!.getBoundingClientRect();return {bg:c.backgroundColor,height:b.height,size:c.fontSize,radius:c.borderRadius,icon:v.width};};return {model:read('.chat-model-button'),mode:read('.perm-mode-chip')};});
   expect(look.mode.bg).toBe('rgba(0, 0, 0, 0)');expect(look.model.bg).toBe('rgba(0, 0, 0, 0)');
   expect(look.mode).toEqual(look.model);
   // Hover gives both the same light background; a popover opened from either hides that button's tooltip.
   for(const selector of ['.chat-model-button','.perm-mode-chip']){
    await page.hover(selector);
    await page.waitForFunction(s=>getComputedStyle(document.querySelector(s)!).backgroundColor==='rgb(241, 243, 245)',selector,{timeout:3000});
    await page.click(selector);
    await page.waitForFunction(s=>document.querySelector('.chat-popover:popover-open')&&!document.querySelector(s)!.hasAttribute('title'),selector,{timeout:3000});
    await page.keyboard.press('Escape');
   }
   expect(errors).toEqual([]);
   await page.close();
  }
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

 for(const width of [420,1200])it('shows per turn what the voice was made with and how long it took, also after the call ('+width+' px)',async()=>{
  const {page,errors,timings}=await open(width);
  await page.locator('.chat-call').click();
  const details=page.locator('.chat-call-details').first();
  await details.locator('summary').click();
  const row=details.locator('li').first();
  await expect.poll(()=>row.innerText().catch(()=>''),{timeout:20000}).toMatch(/첫 소리 [\d,]+ ms · 메인 전달 [\d,]+ ms/);
  expect(await row.innerText()).toMatch(/일반 · gpt-4o-mini-tts · 목소리 alloy · 소리 24 kHz · 장치 [\d.]+ kHz · 재연결 0번/);
  await page.getByRole('button',{name:'음성 대화 끝내기'}).click();
  await expect.poll(()=>timings.length).toBe(1);
  expect(timings[0]!.turns[0]).toEqual({engine:'pipeline',model:'gpt-4o-mini-tts',voice:'alloy',sampleRate:24000,deviceRate:expect.any(Number),reconnects:0,firstAudioMs:expect.any(Number),handoverMs:expect.any(Number),transcriptMs:expect.any(Number),queueMs:expect.any(Number),acceptanceMs:expect.any(Number),acceptedToAudioMs:expect.any(Number)});
  // Nothing that was said leaves with it.
  expect(JSON.stringify(timings)).not.toMatch(/디스크/);
  expect(await details.locator('li').first().isVisible()).toBe(true);
  const fit=await page.evaluate(()=>{const box=document.querySelector('.chat-call-details')!.getBoundingClientRect();return {inside:box.left>=0&&box.right<=innerWidth,sideways:document.documentElement.scrollWidth>innerWidth};});
  expect(fit).toEqual({inside:true,sideways:false});
  await page.screenshot({path:shots+'/call-details-'+width+'.png'});
  // The voice settings show the earlier calls when unfolded.
  await page.getByRole('button',{name:'첨부·음성 메뉴'}).click();
  await page.getByRole('menuitem',{name:'음성 대화 설정'}).click();
  const past=page.getByRole('dialog',{name:'라이브 음성 대화'}).locator('.chat-call-details');
  await past.locator('summary').click();
  await expect.poll(()=>past.innerText()).toContain('gpt-4o-mini-tts · 목소리 alloy');
  await page.screenshot({path:shots+'/past-calls-'+width+'.png'});
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('without an API key or Whisper the browser listens, the system voice answers, and the call says so',async()=>{
  const {page,turns,errors}=await open(1200,{engine:'realtime-gemini',speech:{stt:[],tts:'macos',reason:'OpenAI·Gemini API 키가 없고 이 컴퓨터의 Whisper도 없습니다.'},browser:'fake'});
  await page.locator('.chat-call').click();
  const note=page.locator('.chat-call-note',{hasText:'브라우저가 대신 받아씁니다'});
  await note.waitFor({timeout:15000});
  expect(await note.innerText()).toBe('Gemini Live을(를) 쓸 수 없어 일반 엔진으로 연결합니다: Gemini API 키 연결이 필요합니다. 음성 인식(API 키나 Whisper)이 없어 브라우저가 대신 받아씁니다. Chrome은 말소리를 Google 서버로 보냅니다.');
  await page.waitForFunction(()=>(window as unknown as {__recognitions:{started:boolean}[]}).__recognitions.some(item=>item.started));
  await page.evaluate(()=>(window as unknown as {__recognitions:{say(text:string):void}[]}).__recognitions.at(-1)!.say('디스크 확인해 줘'));
  await expect.poll(()=>turns.length,{timeout:10000}).toBe(1);
  // Only the words go to AgentOS, and the server speaks the answer.
  expect(turns[0]).toMatchObject({text:'디스크 확인해 줘',speak:true});expect(turns[0]!.audio).toBeUndefined();
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('says what is missing and what still works when nothing can recognise speech, and never opens the microphone',async()=>{
  const {page,turns,errors}=await open(1200,{speech:{stt:[],tts:'macos',reason:'OpenAI·Gemini API 키가 없고 이 컴퓨터의 Whisper도 없습니다.'},browser:'none'});
  await page.locator('.chat-call').click();
  const alert=page.locator('.chat-call-error');
  await alert.waitFor({timeout:15000});
  expect(await alert.innerText()).toContain('통화할 수 없습니다. 음성 인식 기능이 AgentOS에도 이 브라우저에도 없습니다. OpenAI·Gemini API 키가 없고 이 컴퓨터의 Whisper도 없습니다. API 키를 연결하거나 이 컴퓨터에 Whisper를 설치하거나 Chrome·Edge·Safari로 여세요. 메인에 글로 보내는 것은 됩니다.');
  expect(await page.evaluate(()=>(window as unknown as {__micOpened:number}).__micOpened)).toBe(0);
  expect(await page.locator('.chat-call-bar').count()).toBe(0);
  expect(await page.locator('.chat-composer textarea, .chat-compose textarea').first().isEnabled()).toBe(true);
  expect(turns).toEqual([]);expect(errors).toEqual([]);
  await page.close();
 },60_000);

 for(const width of [420,1200])for(const scheme of ['light','dark'] as const)it(`composer screenshot ${scheme} ${width}px`,async()=>{
  const {page,errors}=await open(width);
  if(scheme==='dark')await page.evaluate(()=>document.querySelector('.agent-chat-frame')?.setAttribute('data-color-scheme','dark'));
  // Buttons fade their colors (.web-desktop button, 140ms): measure the dark colors once the switch has finished, not halfway.
  await page.waitForFunction(()=>document.getAnimations().every(animation=>!(animation instanceof CSSTransition)||animation.playState!=='running'),undefined,{timeout:5_000});
  const composer=page.locator('.chat-composer');
  const shot=async(name:string)=>{const box=(await composer.boundingBox())!;await page.screenshot({path:`${shots}/${name}-${scheme}-${width}.png`,clip:{x:box.x,y:box.y-6,width:box.width,height:box.height+12}});};
  await shot('empty');
  // Every control stays inside the input box with room to spare, nothing wraps or is cut off, and the box is not taller than before.
  const inside=await page.evaluate(()=>{const box=document.querySelector('.chat-composer-box')!.getBoundingClientRect();return {height:box.height,controls:[...document.querySelectorAll('.chat-composer-box button:not(.chat-plus-menu button)')].map(b=>{const r=b.getBoundingClientRect();return Math.min(r.top-box.top,box.bottom-r.bottom,r.left-box.left,box.right-r.right);})};});
  expect(inside.height).toBeLessThanOrEqual(50);
  for(const room of inside.controls)expect(room).toBeGreaterThanOrEqual(width<520?3:6);
  expect(await lowContrast(page,'.chat-composer-status')).toEqual([]);
  await page.locator('.chat-composer textarea').fill('디스크 사용량 확인해 줘');
  await shot('typed');
  await page.locator('.chat-composer textarea').fill('');
  await page.getByRole('button',{name:'첨부·음성 메뉴'}).click();
  await page.locator('.chat-plus-menu').waitFor();
  await page.screenshot({path:`${shots}/menu-${scheme}-${width}.png`});
  expect(await lowContrast(page,'.chat-plus-menu')).toEqual([]);
  expect(await page.evaluate(()=>{const m=document.querySelector('.chat-plus-menu')!.getBoundingClientRect();return m.left>=0&&m.right<=innerWidth;})).toBe(true);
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
