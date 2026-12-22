import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/*
 * The voice parts of the web chat in a real browser with a fake MediaRecorder: the microphone button, the recording bar with its timer,
 * cancel (nothing is attached) and finish (a webm audio attachment is uploaded), a refused microphone, the transcript under a voice
 * message, the "음성으로 답하기" switch with the player of a spoken answer, and the voice settings. The server routes are scripted.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('voice in the agent chat in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'voice-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/agent-chat-voice-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();});

 const state={voiceOn:false,uploads:[] as {name:string;bytes:number}[],speechPosts:0,settings:{stt:'auto',tts:'off',voice:''},puts:[] as unknown[],speech:'ready' as 'ready'|'failed'};
 async function open(mic:'ok'|'denied'='ok'){
  const context=await browser.newContext({viewport:{width:900,height:900}});
  contexts.push(context);
  const page=await context.newPage();
  Object.assign(state,{voiceOn:false,uploads:[],speechPosts:0,puts:[],speech:'ready',settings:{stt:'auto',tts:'off',voice:''}});
  await page.addInitScript(mode=>{
   const w=window as unknown as {__stopped:number;__started:number};w.__stopped=0;w.__started=0;
   Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:async()=>{
    if(mode==='denied')throw new DOMException('no','NotAllowedError');
    w.__started++;return {getTracks:()=>[{stop:()=>{w.__stopped++;}}]};
   }}});
   class FakeRecorder{
    static isTypeSupported(type:string){return type.startsWith('audio/webm');}
    state='inactive';mimeType:string;ondataavailable:((event:{data:Blob})=>void)|null=null;onstop:(()=>void)|null=null;onerror:(()=>void)|null=null;
    constructor(_stream:unknown,options?:{mimeType?:string}){this.mimeType=options?.mimeType??'audio/webm';}
    start(){this.state='recording';setTimeout(()=>this.ondataavailable?.({data:new Blob([new Uint8Array(2048).fill(7)],{type:'audio/webm'})}),50);}
    stop(){if(this.state!=='recording')return;this.state='inactive';setTimeout(()=>{this.ondataavailable?.({data:new Blob([new Uint8Array(1024).fill(8)],{type:'audio/webm'})});this.onstop?.();},10);}
   }
   (window as unknown as {MediaRecorder:unknown}).MediaRecorder=FakeRecorder;
  },mic);
  const json=(route:{fulfill:(init:object)=>Promise<void>},body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  await page.route('**/api/owner/session',route=>json(route,{csrfToken:'t'}));
  await page.route('**/api/native-agent/attachments',async route=>{
   const body=route.request().postDataJSON() as {name:string;data:string};
   const bytes=Math.ceil(body.data.length*0.75);state.uploads.push({name:body.name,bytes});
   return json(route,{id:crypto.randomUUID(),name:body.name,mimeType:'audio/webm',bytes},201);
  });
  await page.route('**/api/native-agent/attachments/*',route=>route.fulfill({status:200,contentType:'audio/ogg',body:Buffer.from('OggS')}));
  await page.route(/\/api\/native-agent\/sessions\/[^/]+\/voice$/,async route=>{
   if(route.request().method()==='PUT')state.voiceOn=(route.request().postDataJSON() as {enabled:boolean}).enabled;
   return json(route,{enabled:state.voiceOn,backend:'macos'});
  });
  await page.route(/\/api\/native-agent\/runs\/[^/]+\/speech$/,async route=>{
   if(route.request().method()==='POST'){state.speechPosts++;await new Promise(resolve=>setTimeout(resolve,300));return json(route,state.speech==='ready'?{state:'ready'}:{state:'failed',note:'음성 합성에 실패했습니다.'});}
   return route.fulfill({status:200,contentType:'audio/mp4',body:Buffer.from('....ftypM4A ')});
  });
  await page.route('**/api/native-agent/voice',async route=>{
   if(route.request().method()==='PUT'){const patch=route.request().postDataJSON() as Record<string,string>;state.puts.push(patch);Object.assign(state.settings,patch);}
   return json(route,{settings:state.settings,stt:['openai','local'],tts:{openai:false,macos:true},openAiVoices:['alloy','nova']});
  });
  await page.goto(base);
  await page.waitForSelector('textarea');
  return page;
 }
 const stopped=(page:Page)=>page.evaluate(()=>(window as unknown as {__stopped:number}).__stopped);

 it('records with a timer, cancels without attaching and releases the microphone',async()=>{
  const page=await open();
  const mic=page.getByRole('button',{name:'음성 녹음'});
  await mic.click();
  const bar=page.getByRole('group',{name:'음성 녹음 중'});
  await bar.waitFor();
  expect(await page.getByRole('button',{name:'녹음 끝내고 첨부'}).getAttribute('aria-pressed')).toBe('true');
  await page.waitForFunction(()=>/^00:0[1-9]$/.test(document.querySelector('.chat-voice-time')?.textContent??''),null,{timeout:5000});
  await bar.getByRole('button',{name:'취소'}).click();
  await bar.waitFor({state:'detached'});
  expect(await page.locator('.chat-attach-card').count()).toBe(0);
  expect(state.uploads).toEqual([]);
  expect(await stopped(page)).toBe(1);
 },30000);

 it('finishing attaches a webm recording that is uploaded as an audio file',async()=>{
  const page=await open();
  await page.getByRole('button',{name:'음성 녹음'}).click();
  await page.getByRole('group',{name:'음성 녹음 중'}).getByRole('button',{name:'완료'}).click();
  await page.locator('.chat-attach-card').waitFor();
  await page.waitForFunction(()=>(document.querySelector('#ids')?.textContent??'').length>10);
  expect(state.uploads).toHaveLength(1);
  expect(state.uploads[0]!.name).toMatch(/^voice-.*\.webm$/);
  expect(state.uploads[0]!.bytes).toBeGreaterThanOrEqual(1024);
  expect(await stopped(page)).toBe(1);
 },30000);

 it('says so when the microphone is refused',async()=>{
  const page=await open('denied');
  await page.getByRole('button',{name:'음성 녹음'}).click();
  expect(await page.getByRole('alert').first().innerText()).toContain('마이크 사용이 허용되지 않았습니다');
  expect(await page.locator('.chat-voice-bar').count()).toBe(0);
 },30000);

 it('shows the transcript under a voice message with its player',async()=>{
  const page=await open();
  const figure=page.locator('.chat-voice-message');
  expect(await figure.locator('audio').getAttribute('src')).toMatch(/^\/api\/native-agent\/attachments\//);
  expect(await figure.locator('figcaption').innerText()).toContain('받아쓰기 · 7초');
  expect(await figure.locator('.chat-voice-transcript').innerText()).toBe('내일 회의 일정을 알려줘');
 },30000);

 it('the speaker switch turns spoken answers on and a player appears under the answer',async()=>{
  const page=await open();
  expect(await page.locator('.chat-voice-player').count()).toBe(0);
  const toggle=page.getByRole('button',{name:'음성으로 답하기'});
  expect(await toggle.getAttribute('aria-pressed')).toBe('false');
  await toggle.click();
  await page.waitForFunction(()=>document.querySelector('.chat-voice-toggle')?.getAttribute('aria-pressed')==='true');
  expect(state.voiceOn).toBe(true);
  await page.locator('.chat-voice-player').waitFor();
  expect(await page.locator('.chat-voice-player').getAttribute('src')).toMatch(/\/runs\/.*\/speech$/);
  expect(state.speechPosts).toBe(1);
 },30000);

 it('a failed synthesis is a small note, not an error',async()=>{
  const page=await open();
  state.speech='failed';
  await page.getByRole('button',{name:'음성으로 답하기'}).click();
  await page.locator('.chat-voice-note').filter({hasText:'음성 합성에 실패했습니다.'}).waitFor();
  expect(await page.locator('.chat-voice-player').count()).toBe(0);
 },30000);

 it('the voice settings show what is available and save a change',async()=>{
  const page=await open();
  const panel=page.locator('details.chat-panel');
  await panel.locator('summary').click();
  expect(await panel.innerText()).toContain('OpenAI, 로컬 whisper');
  await panel.getByLabel('음성 답변').selectOption('macos');
  await page.waitForFunction(()=>document.querySelector('details.chat-panel summary')?.textContent?.includes('답변 macOS'));
  expect(state.puts).toEqual([{tts:'macos'}]);
 },30000);
});
