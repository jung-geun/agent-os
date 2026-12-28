import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/*
 * The live voice overlay in a real browser: it fits a 420 px phone and a 1200 px desktop window, lists fake microphones and speakers
 * (numbered before permission, named after it, remembered, refreshed on devicechange, "시스템 출력만 가능" without setSinkId), shows why
 * an engine cannot be used, and runs a whole Gemini Live conversation against a fake Live WebSocket: microphone audio goes up as 16 kHz
 * PCM, the model's ask_agent call reaches the agent through /voice/live/turn and the agent's answer goes back as the tool response.
 * GPT-Live against a fake WebRTC peer: the offer goes through /voice/live/connect, a client delegation runs the agent and its result
 * goes back as session.commentary.append, the talk is recorded in the chat and the session time reported (ended with the final usage).
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots='/tmp/agentos-voice-live-shots';
const chrome=await chromium.launch({channel:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required']}):null);
const session='7a1b2c3d-1111-4222-8333-444455556666';

describe.skipIf(chrome===null)('live voice overlay in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  await mkdir(shots,{recursive:true});
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'voice-live-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/voice-live-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();});

 const state={puts:[] as unknown[],turns:[] as Record<string,unknown>[],tokens:0,reconnects:[] as Record<string,unknown>[],connects:[] as Record<string,unknown>[],usage:[] as Record<string,unknown>[],transcripts:[] as Record<string,unknown>[],early:[] as Record<string,unknown>[]};
 const status=(engine='pipeline')=>({
  settings:{engine,openaiModel:'gpt-realtime-2.1',openaiVoice:'marin',geminiModel:'gemini-2.5-flash-native-audio-latest',geminiVoice:'Kore',pipelineTts:'auto',pipelineVoice:'',vadSensitivity:'medium',pushToTalk:false,language:''},
  engines:{pipeline:{ok:true},'realtime-openai':{ok:false,reason:'OpenAI 구독 로그인 연결만 있습니다. 실시간 음성(Realtime/Live)은 구독 로그인으로는 쓸 수 없고 OpenAI API 키 연결이 필요합니다.'},'realtime-gemini':{ok:true},'gpt-live':{ok:true}},
  pipeline:{stt:['openai'],tts:'openai'},voices:{openai:['marin','cedar'],gemini:['Kore','Puck'],gptLive:['marin','noeul'],pipeline:['alloy','nova']},mintsLeft:6,
 });
 async function open(width:number,options:{sink?:boolean;burst?:boolean|'held';legacyEarlyStart?:boolean;delayPipeline?:boolean;holdFirstAudio?:Promise<void>;pushToTalk?:boolean;server?:{stt:string[];tts:string|null};speech?:'fake'|'none';gemini?:'unmarked'|'silent'|'diagnostics'}={}){
  const context=await browser.newContext({viewport:{width,height:900}});
  contexts.push(context);
  const page=await context.newPage();
  Object.assign(state,{puts:[],turns:[],tokens:0,reconnects:[],connects:[],usage:[],transcripts:[],early:[]});
  let current=status();
  if(options.pushToTalk)current={...current,settings:{...current.settings,pushToTalk:true}};
  if(options.legacyEarlyStart)current={...current,settings:{...current.settings,earlyStart:true} as typeof current.settings};
  if(options.server)current={...current,engines:{...current.engines,pipeline:options.server.stt.length&&options.server.tts?{ok:true}:{ok:false,reason:'OpenAI·Gemini API 키가 없고 이 컴퓨터의 Whisper도 없습니다.'} as {ok:boolean}},pipeline:options.server} as typeof current;
  await page.addInitScript(({sink,burst,speech,gemini})=>{
   const w=window as unknown as Record<string,unknown>;
   let allowed=false;const listeners=new Set<()=>void>();const stopped:string[]=[];
   const devices=()=>[
    {deviceId:'default',kind:'audioinput',label:allowed?'Default - USB Headset':'',groupId:'g'},
    {deviceId:'mic-built-in',kind:'audioinput',label:allowed?'MacBook Microphone':'',groupId:'g1'},
    ...(w.__unplugged?[]:[{deviceId:'mic-usb',kind:'audioinput',label:allowed?'USB Headset':'',groupId:'g2'}]),
    {deviceId:'default',kind:'audiooutput',label:allowed?'Default - Speakers':'',groupId:'g'},
    {deviceId:'out-hdmi',kind:'audiooutput',label:allowed?'HDMI Display':'',groupId:'g3'},
   ];
   w.__media={stopped,constraints:[] as unknown[],change:()=>{for(const listener of listeners)listener();}};
   Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
    enumerateDevices:async()=>devices(),
    addEventListener:(_type:string,listener:()=>void)=>listeners.add(listener),
    removeEventListener:(_type:string,listener:()=>void)=>listeners.delete(listener),
    getUserMedia:async(constraints:unknown)=>{
     allowed=true;(w.__media as {constraints:unknown[]}).constraints.push(constraints);
     // A real stream (a quiet tone) so Web Audio, the meter and the worklet run on it.
     const context=new AudioContext(),tone=context.createOscillator(),gain=context.createGain(),out=context.createMediaStreamDestination();
     gain.gain.value=0.3;
     // burst: one second of "speech" after a short pause, then silence (for the pipeline's voice detector).
     // held: silence until the test talks.
     w.__talk=()=>{gain.gain.cancelScheduledValues(context.currentTime);gain.gain.setValueAtTime(0.3,context.currentTime);};
     if(burst==='held')gain.gain.value=0;
     else if(burst){gain.gain.setValueAtTime(0,context.currentTime);gain.gain.setValueAtTime(0.3,context.currentTime+0.5);gain.gain.setValueAtTime(0,context.currentTime+1.5);}
     tone.connect(gain);gain.connect(out);tone.start();
     for(const track of out.stream.getTracks()){const stop=track.stop.bind(track);track.stop=()=>{stopped.push(track.id);stop();};}
     return out.stream;
    },
   }});
   if(!sink)delete (HTMLMediaElement.prototype as unknown as {setSinkId?:unknown}).setSinkId;
   // A fake Gemini Live endpoint: setup → setupComplete; after some microphone audio the "model" hears a request and calls ask_agent.
   const log:{url:string;sent:Record<string,unknown>[];words?:(text:string)=>void;reconnect?:()=>void;interrupt?:()=>void;stops?:number}={url:'',sent:[]};w.__gemini=log;
   const halt=AudioBufferSourceNode.prototype.stop;
   AudioBufferSourceNode.prototype.stop=function(...args){log.stops=(log.stops??0)+1;return halt.apply(this,args);};
   class FakeSocket{
    static OPEN=1;readyState=0;onopen:(()=>void)|null=null;onmessage:((event:{data:string})=>void)|null=null;onclose:((event:{code:number;reason:string})=>void)|null=null;onerror:(()=>void)|null=null;
    private called=false;
    constructor(url:string){log.url=url;log.words=text=>this.reply({serverContent:{inputTranscription:{text}}});log.interrupt=()=>this.reply({serverContent:{interrupted:true}});log.reconnect=()=>this.reply({sessionResumptionUpdate:{resumable:true,newHandle:'resume-test'},goAway:{timeLeft:'5s'}});setTimeout(()=>{this.readyState=1;this.onopen?.();},20);}
    private reply(value:unknown){setTimeout(()=>this.onmessage?.({data:JSON.stringify(value)}),5);}
    send(text:string){
     const message=JSON.parse(text) as Record<string,unknown>;log.sent.push(message);
     if(message.setup){this.called=Boolean((message.setup as {sessionResumption?:{handle?:string}}).sessionResumption?.handle);this.reply({setupComplete:{}});}
     const audio=(message.realtimeInput as {audio?:{data:string}}|undefined)?.audio;
     // Unlike the transcript-only cases, diagnostics needs the actual fake utterance to start before the server transcribes it.
     if(audio&&!this.called&&log.sent.filter(item=>item.realtimeInput).length>=3&&(gemini!=='diagnostics'||/[^A=]/.test(audio.data))){
      this.called=true;
      this.reply({serverContent:{inputTranscription:{text:'디스크 '}}});
      // `unmarked`: no message ever says that the words are finished; `silent`: the model does not answer either.
      if(gemini!=='silent')this.reply({serverContent:{outputTranscription:{text:'에이전트에게 맡길게요.'},turnComplete:true}});
      setTimeout(()=>this.reply({serverContent:{inputTranscription:{text:'확인해 줘',...gemini?{}:{finished:true}}}}),220);
      setTimeout(()=>this.reply({toolCall:{functionCalls:[{id:'fc-1',name:'ask_agent',args:{request:'디스크 사용량 확인'}}]}}),30);
     }
     if((message.realtimeInput as {text?:string}|undefined)?.text?.includes('40%')){
      this.reply({serverContent:{outputTranscription:{text:'디스크는 40% 사용 중이에요.'},modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:btoa(String.fromCharCode(...new Uint8Array(48_000)))}}]}}});
      this.reply({serverContent:{turnComplete:true}});
     }
    }
    close(){this.readyState=3;}
   }
   w.WebSocket=FakeSocket;
   // A fake GPT-Live WebRTC peer: the data channel opens once the answer is applied, the owner asks for something, the model says it
   // will check and delegates; session.close is answered with session.closed and the final usage.
   const gpt:{sent:Record<string,unknown>[];answer:string;closed:boolean}={sent:[],answer:'',closed:false};w.__gpt=gpt;
   class FakeChannel{
    readyState='connecting';onmessage:((event:{data:string})=>void)|null=null;onclose:(()=>void)|null=null;
    private emit(value:unknown,delay:number){setTimeout(()=>this.onmessage?.({data:JSON.stringify(value)}),delay);}
    open(){
     this.readyState='open';
     this.emit({type:'session.started',event_id:'e1',session:{id:'live_fake'}},5);
     this.emit({type:'session.input_transcript.delta',event_id:'e2',delta:'디스크 ',start_ms:1000,end_ms:1200},20);
     this.emit({type:'session.input_transcript.delta',event_id:'e3',delta:'확인해 줘',start_ms:1200,end_ms:1500},40);
     this.emit({type:'session.output_transcript.delta',event_id:'e4',delta:'확인해 볼게요.',start_ms:1600,end_ms:2000},60);
     this.emit({type:'session.delegation.created',event_id:'e5',offset_ms:1700,delegation:{id:'del_1',type:'delegation',target:'client'}},120);
     this.emit({type:'session.usage.updated',event_id:'e6',usage:{seconds:12}},150);
    }
    send(text:string){
     const event=JSON.parse(text) as Record<string,unknown>;gpt.sent.push(event);
     if(event.type==='session.commentary.append')this.emit({type:'session.output_transcript.delta',event_id:'e7',delta:'디스크는 사십 퍼센트 사용 중이에요.',start_ms:5000,end_ms:6000},10);
     if(event.type==='session.close')this.emit({type:'session.closed',event_id:'e8',reason:'close_requested',session:{id:'live_fake'},usage:{seconds:20}},10);
    }
    close(){this.readyState='closed';}
   }
   class FakePeer{
    iceGatheringState='complete';connectionState='new';localDescription:{type:string;sdp:string}|null=null;
    ontrack:unknown=null;onconnectionstatechange:unknown=null;private channel:FakeChannel|null=null;
    addTrack(){}addEventListener(){}removeEventListener(){}
    createDataChannel(label:string){if(label!=='oai-events')throw new Error('label');this.channel=new FakeChannel();return this.channel;}
    async createOffer(){return {type:'offer',sdp:'v=0\r\no=- fake offer\r\n'};}
    async setLocalDescription(description:{type:string;sdp:string}){this.localDescription=description;}
    async setRemoteDescription(description:{sdp:string}){gpt.answer=description.sdp;setTimeout(()=>this.channel?.open(),10);}
    close(){gpt.closed=true;}
   }
   w.RTCPeerConnection=FakePeer;
   // The browser's own speech: a fake recognition the test can speak into, and a fake voice that records what it was asked to say.
   const spoken:{text:string;lang:string}[]=[];w.__spoken=spoken;
   if(speech==='none'){for(const name of ['SpeechRecognition','webkitSpeechRecognition','speechSynthesis','SpeechSynthesisUtterance'])Object.defineProperty(window,name,{configurable:true,value:undefined});}
   if(speech==='fake'){
    const instances:FakeRecognition[]=[];w.__recognitions=instances;
    class FakeRecognition{
     lang='';continuous=false;interimResults=false;maxAlternatives=1;started=false;
     onresult:((event:unknown)=>void)|null=null;onerror:((event:{error:string})=>void)|null=null;onend:(()=>void)|null=null;onstart:(()=>void)|null=null;
     constructor(){instances.push(this);}
     start(){this.started=true;}
     stop(){this.started=false;setTimeout(()=>this.onend?.(),0);}
     abort(){this.started=false;}
     say(text:string,isFinal=true){this.onresult?.({resultIndex:0,results:[Object.assign([{transcript:text}],{isFinal,length:1})]});}
    }
    w.SpeechRecognition=FakeRecognition;w.webkitSpeechRecognition=FakeRecognition;
    w.SpeechSynthesisUtterance=class{text:string;lang='';onend:(()=>void)|null=null;onerror:(()=>void)|null=null;constructor(text:string){this.text=text;}};
    Object.defineProperty(window,'speechSynthesis',{configurable:true,value:{speak(utterance:{text:string;lang:string;onend:(()=>void)|null}){spoken.push({text:utterance.text,lang:utterance.lang});setTimeout(()=>utterance.onend?.(),30);},cancel(){}}});
   }
  },{sink:options.sink!==false,burst:options.burst??false,speech:options.speech,gemini:options.gemini});
  const json=(route:{fulfill:(init:object)=>Promise<void>},body:unknown,code=200)=>route.fulfill({status:code,contentType:'application/json',body:JSON.stringify(body)});
  await page.route('**/api/owner/session',route=>json(route,{csrfToken:'t'}));
  await page.route('**/api/native-agent/voice/live',async route=>{
   if(route.request().method()==='PUT'){const patch=route.request().postDataJSON() as Record<string,unknown>;state.puts.push(patch);current={...current,settings:{...current.settings,...patch} as typeof current.settings};}
   return json(route,current);
  });
  await page.route('**/api/native-agent/voice/live/main',route=>json(route,{id:session}));
  await page.route('**/api/native-agent/voice/live/updates?*',async route=>{
   const after=Number(new URL(route.request().url()).searchParams.get('after'));
   const ready=after===0&&state.turns.some(turn=>turn.acceptedOnly);
   return json(route,{after:ready?1:Math.max(0,after),items:ready?[{kind:'answer',id:'7a1b2c3d-1111-4222-8333-000000000001',key:'result',text:'디스크는 40% 사용 중입니다.'}]:[]});
  });
  await page.route('**/api/native-agent/voice/live/token',async route=>{
   state.tokens++;const request=route.request().postDataJSON() as {resume?:string};if(request.resume)state.reconnects.push(request);
   expect(route.request().headers()['x-agent-os-csrf']).toBe('t');
   return json(route,{engine:'realtime-gemini',token:'auth_tokens/fake',expiresAt:new Date(Date.now()+1800_000).toISOString(),newSessionExpiresAt:new Date(Date.now()+60_000).toISOString(),model:'gemini-2.5-flash-native-audio-latest',voice:'Kore',callId:session,wsUrl:'wss://fake-gemini.invalid/ws/Constrained',setup:{model:'models/gemini-2.5-flash-native-audio-latest',tools:[],systemInstruction:{parts:[{text:'이름 후보는 솔과 별'}]},...request.resume?{sessionResumption:{handle:request.resume}}:{}}});
  });
  await page.route('**/api/native-agent/voice/live/connect',async route=>{
   state.connects.push(route.request().postDataJSON() as Record<string,unknown>);
   expect(route.request().headers()['x-agent-os-csrf']).toBe('t');
   return json(route,{engine:'gpt-live',sdp:'v=0\r\no=- fake answer\r\n',liveSessionId:'live_fake',model:'gpt-live-1.1',voice:'marin',usageId:'7a1b2c3d-1111-4222-8333-0000000000aa'});
  });
  await page.route('**/api/native-agent/voice/live/early',async route=>{
   const body=route.request().postDataJSON() as Record<string,unknown>;state.early.push(body);
   if(body.action==='cancel')return json(route,{state:'cancelled',runId:body.runId,cancelled:true});
   return json(route,{state:'started',runId:'7a1b2c3d-1111-4222-8333-0000000000ee',sessionId:session,created:true,text:body.text});
  });
  await page.route('**/api/native-agent/voice/live/usage',async route=>{state.usage.push(route.request().postDataJSON() as Record<string,unknown>);return json(route,{ok:true});});
  await page.route('**/api/native-agent/voice/live/transcript',async route=>{state.transcripts.push(route.request().postDataJSON() as Record<string,unknown>);return json(route,{sessionId:session,created:true,recorded:true});});
  await page.route('**/api/native-agent/voice/live/turn',async route=>{
   const body=route.request().postDataJSON() as Record<string,unknown>;state.turns.push(body);
   if(body.audio){
    if(state.turns.length===1)await options.holdFirstAudio;
    // The pipeline: what was heard, the answer as sentences with their audio (a short silent WAV each), then the end.
    const wav=(()=>{const bytes=new Uint8Array(44+4800),view=new DataView(bytes.buffer);const text=(at:number,value:string)=>{for(let index=0;index<value.length;index++)bytes[at+index]=value.charCodeAt(index);};text(0,'RIFF');view.setUint32(4,36+4800,true);text(8,'WAVEfmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,24000,true);view.setUint32(28,48000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);text(36,'data');view.setUint32(40,4800,true);return Buffer.from(bytes).toString('base64');})();
    const lines=[{type:'transcript',text:'오늘 일정 알려줘'},{type:'session',sessionId:session,created:true},{type:'run',runId:'7a1b2c3d-1111-4222-8333-000000000002',steered:false},{type:'sentence',index:0,text:'오늘은 회의가 두 개 있습니다.'},{type:'audio',index:0,mimeType:'audio/wav',data:wav,backend:'openai'},{type:'sentence',index:1,text:'오후 세 시에 시작합니다.'},{type:'audio',index:1,mimeType:'audio/wav',data:wav,backend:'openai'},{type:'final',state:'succeeded',text:'오늘은 회의가 두 개 있습니다. 오후 세 시에 시작합니다.'}];
    return route.fulfill({status:200,contentType:'application/x-ndjson',body:lines.map(line=>JSON.stringify(line)).join('\n')+'\n'});
   }
   if(body.source==='pipeline'&&body.text){
    if(options.delayPipeline&&state.turns.length===1)await new Promise(resolve=>setTimeout(resolve,600));
    const lines=[{type:'session',sessionId:session,created:true},{type:'run',runId:'7a1b2c3d-1111-4222-8333-000000000003',steered:false},{type:'sentence',index:0,text:'오늘은 회의가 두 개 있습니다.'},{type:'sentence',index:1,text:'오후 세 시에 시작합니다.'},{type:'final',state:'succeeded',text:'오늘은 회의가 두 개 있습니다. 오후 세 시에 시작합니다.'}];
    return route.fulfill({status:200,contentType:'application/x-ndjson',body:lines.map(line=>JSON.stringify(line)).join('\n')+'\n'});
   }
   const lines=[{type:'session',sessionId:session,created:true},{type:'run',runId:'7a1b2c3d-1111-4222-8333-000000000001',steered:false},{type:'status',text:'exec: df -h'},{type:'final',state:'succeeded',text:'디스크는 40% 사용 중입니다.'}];
   await new Promise(resolve=>setTimeout(resolve,250));
   return route.fulfill({status:200,contentType:'application/x-ndjson',body:lines.map(line=>JSON.stringify(line)).join('\n')+'\n'});
  });
  await page.goto(base);
  await page.getByRole('button',{name:'라이브 음성 대화'}).click();
  await page.getByRole('dialog',{name:'라이브 음성 대화'}).waitFor();
  await page.getByText('일반 (모든 모델)').waitFor();
  return page;
 }
 /** Nothing of the overlay sticks out of the window or scrolls sideways. */
 async function fits(page:Page){
  return page.evaluate(()=>{
   const dialog=document.querySelector('.voice-live') as HTMLElement,rect=dialog.getBoundingClientRect();
   const outside=[...dialog.querySelectorAll('*')].filter(element=>{const box=element.getBoundingClientRect();return box.width>0&&(box.right>rect.right+1||box.left<rect.left-1);}).map(element=>element.className||element.tagName);
   return {inside:rect.left>=0&&rect.right<=window.innerWidth&&rect.top>=0&&rect.bottom<=window.innerHeight+1,sideways:dialog.scrollWidth>dialog.clientWidth+1,outside,width:Math.round(rect.width)};
  });
 }

 for(const width of [320,420,1200,1600])it('fits a '+width+' px window with every control visible',async()=>{
  const page=await open(width);
  await page.emulateMedia({colorScheme:width===320||width===1600?'dark':'light'});
  await page.locator('details.voice-live-settings summary').click();
  const result=await fits(page);
  expect(result.inside,JSON.stringify(result)).toBe(true);
  expect(result.sideways).toBe(false);
  expect(result.outside).toEqual([]);
  expect(result.width).toBeLessThanOrEqual(Math.min(560,width));
  // The close button sits at the top right of the header, on the body's right padding, centred on the title row.
  const layout=await page.evaluate(()=>{
   const box=(selector:string)=>{const rect=document.querySelector(selector)!.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,height:rect.height};};
   const dialog=box('.voice-live'),head=box('.voice-live-head'),close=box('.voice-live-close'),title=box('.voice-live-head h2'),body=box('.voice-live-engines'),actions=box('.voice-live-actions');
   return {dialog,head,close,title,body,actions};
  });
  expect(Math.abs(layout.close.right-layout.body.right),JSON.stringify(layout)).toBeLessThanOrEqual(1);
  expect(layout.close.top).toBeGreaterThanOrEqual(layout.head.top);expect(layout.close.bottom).toBeLessThanOrEqual(layout.head.bottom+0.5);
  expect(Math.abs((layout.close.top+layout.close.bottom)/2-(layout.title.top+layout.title.bottom)/2)).toBeLessThanOrEqual(2);
  expect(layout.head.top-layout.dialog.top).toBeLessThanOrEqual(1);
  expect(layout.close.height).toBeGreaterThanOrEqual(32);
  expect(Math.abs(layout.actions.right-layout.body.right)).toBeLessThanOrEqual(1);
  for(const name of ['시작','출력 테스트 소리','마이크 확인'])expect(await page.getByRole('button',{name,exact:true}).isVisible(),name).toBe(true);
  expect(await page.getByLabel('마이크 장치').isVisible()).toBe(true);
  expect(await page.getByLabel('스피커 장치').isVisible()).toBe(true);
  await page.screenshot({path:shots+'/overlay-'+width+'.png'});
 },45000);

 it('lists devices: numbered before permission, named after it, remembered and refreshed when a device goes away',async()=>{
  const page=await open(900);
  const mic=page.getByLabel('마이크 장치'),speaker=page.getByLabel('스피커 장치');
  await page.waitForFunction(()=>document.querySelectorAll('.voice-live-devices option').length>=5);
  expect(await mic.locator('option').allInnerTexts()).toEqual(['기본 장치','마이크 1','마이크 2']);
  expect(await page.getByText('권한 허용 후 장치 이름이 보입니다.').isVisible()).toBe(true);
  await page.getByRole('button',{name:'마이크 권한 허용'}).click();
  await page.waitForFunction(()=>[...document.querySelectorAll('option')].some(option=>option.textContent==='USB Headset'));
  expect(await mic.locator('option').allInnerTexts()).toEqual(['기본 장치 (USB Headset)','MacBook Microphone','USB Headset']);
  expect(await speaker.locator('option').allInnerTexts()).toEqual(['기본 장치 (Speakers)','HDMI Display']);
  expect(await page.getByText('권한 허용 후 장치 이름이 보입니다.').count()).toBe(0);
  await mic.selectOption('mic-usb');await speaker.selectOption('out-hdmi');
  expect(await page.evaluate(()=>[localStorage.getItem('agentos.voiceLive.input'),localStorage.getItem('agentos.voiceLive.output')])).toEqual(['mic-usb','out-hdmi']);
  // The test chime goes to the chosen speaker.
  await page.getByRole('button',{name:'출력 테스트 소리'}).click();
  // The meter moves with the preview microphone, which asks for the chosen device with echo cancellation.
  await page.getByRole('button',{name:'마이크 확인'}).click();
  await page.waitForFunction(()=>Number(document.querySelector('[role=meter]')?.getAttribute('aria-valuenow'))>0,null,{timeout:5000});
  const constraints=await page.evaluate(()=>(window as unknown as {__media:{constraints:{audio:Record<string,unknown>}[]}}).__media.constraints.at(-1));
  expect(constraints!.audio).toMatchObject({deviceId:{exact:'mic-usb'},echoCancellation:true,noiseSuppression:true,autoGainControl:true});
  await page.getByRole('button',{name:'마이크 확인 끄기'}).click();
  // Unplugged: the list follows and the choice falls back to the default.
  await page.evaluate(()=>{const w=window as unknown as {__unplugged:boolean;__media:{change:()=>void}};w.__unplugged=true;w.__media.change();});
  await page.waitForFunction(()=>![...document.querySelectorAll('option')].some(option=>option.textContent==='USB Headset'));
  expect(await mic.inputValue()).toBe('default');
 },45000);

 it('says when the speaker cannot be chosen and why an engine is unavailable, with the cost warning for realtime',async()=>{
  const page=await open(900,{sink:false});
  expect(await page.getByText('시스템 출력만 가능').isVisible()).toBe(true);
  expect(await page.getByText('구독 로그인으로는 쓸 수 없고').isVisible()).toBe(true);
  expect(await page.locator('.voice-live-cost').count()).toBe(0);
  await page.getByLabel(/Gemini Live/).check();
  await page.locator('.voice-live-cost').waitFor();
  await expect.poll(()=>state.puts).toEqual([{engine:'realtime-gemini'}]);
  await page.getByLabel(/OpenAI Realtime/).check();
  expect(await page.getByRole('button',{name:'시작'}).isDisabled()).toBe(true);
 },45000);

 it('uses the transcript once and delivers one main answer, with typed context and Gemini session resumption',async()=>{
  const page=await open(900,{burst:true});
  await page.getByLabel(/Gemini Live/).check();
  await page.getByRole('button',{name:'시작'}).click();
  await page.locator('.voice-live-captions li[data-who="user"]').filter({hasText:'디스크 확인해 줘'}).waitFor({timeout:10000});
  await page.locator('.voice-live-captions li[data-who="ai"]').filter({hasText:'디스크는 40% 사용 중이에요.'}).waitFor({timeout:10000});
  const gemini=await page.evaluate(()=>(window as unknown as {__gemini:{url:string;sent:Record<string,unknown>[]}}).__gemini);
  expect(gemini.url).toBe('wss://fake-gemini.invalid/ws/Constrained?access_token=auth_tokens%2Ffake');
  expect(gemini.sent[0]).toMatchObject({setup:{model:'models/gemini-2.5-flash-native-audio-latest',systemInstruction:{parts:[{text:'이름 후보는 솔과 별'}]}}});
  const audio=gemini.sent.filter(item=>item.realtimeInput) as {realtimeInput:{audio:{mimeType:string;data:string}}}[];
  expect(audio.length).toBeGreaterThanOrEqual(3);
  expect(audio[0]!.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000');
  expect(state.turns).toHaveLength(1);
  expect(state.transcripts).toEqual([]);
  expect(state.turns[0]).toMatchObject({sessionId:session,text:'디스크 확인해 줘',speak:false,source:'ask_agent',acceptedOnly:true});
  expect(gemini.sent.find(item=>item.toolResponse)).toBeTruthy();
  expect(await page.locator('#session').innerText()).toBe(session);
  await page.evaluate(id=>window.dispatchEvent(new CustomEvent('agentos:main-typed',{detail:{id,key:'typed-test',text:'오후로 바꿔 주세요'}})),session);
  const sent=()=>page.evaluate(()=>(window as unknown as {__gemini:{sent:Record<string,unknown>[]}}).__gemini.sent);
  await expect.poll(async()=>(await sent()).filter(item=>item.clientContent)).toEqual([{clientContent:{turns:[{role:'user',parts:[{text:'Typed context only: "오후로 바꿔 주세요"'}]}],turnComplete:false}}]);
  expect((await sent()).some(item=>(item.realtimeInput as {text?:string}|undefined)?.text?.includes('오후로 바꿔 주세요'))).toBe(false);
  expect((await sent()).filter(item=>(item.realtimeInput as {text?:string}|undefined)?.text?.includes('verified main-agent answer'))).toHaveLength(1);
  const stops=()=>page.evaluate(()=>(window as unknown as {__gemini:{stops?:number}}).__gemini.stops??0);
  const before=await stops();
  await page.evaluate(()=>(window as unknown as {__gemini:{interrupt:()=>void}}).__gemini.interrupt());
  await expect.poll(stops).toBeGreaterThan(before);
  await page.evaluate(()=>(window as unknown as {__gemini:{reconnect:()=>void}}).__gemini.reconnect());
  await expect.poll(()=>state.reconnects).toEqual([{engine:'realtime-gemini',callId:session,resume:'resume-test'}]);
  expect(state.turns).toHaveLength(1);
  await page.screenshot({path:shots+'/gemini-conversation.png'});
  // Mute, then end: the microphone is released.
  await page.getByRole('button',{name:'음소거',exact:true}).click();
  expect(await page.getByRole('button',{name:'음소거 해제'}).getAttribute('aria-pressed')).toBe('true');
  await page.getByRole('button',{name:'종료'}).click();
  await page.getByRole('button',{name:'시작'}).waitFor();
  expect(await page.evaluate(()=>(window as unknown as {__media:{stopped:string[]}}).__media.stopped.length)).toBeGreaterThanOrEqual(1);
  // Escape closes the overlay.
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state:'detached'});
 },45000);

 it('hands a request over once when Gemini never marks the words as finished',async()=>{
  const page=await open(900,{burst:true,gemini:'unmarked'});
  await page.getByLabel(/Gemini Live/).check();
  await page.getByRole('button',{name:'시작'}).click();
  await expect.poll(()=>state.turns.length,{timeout:10000}).toBe(1);
  expect(state.turns[0]).toMatchObject({sessionId:session,text:'디스크 확인해 줘',source:'ask_agent',acceptedOnly:true});
  // The main agent's answer is still read, and nothing is sent again.
  await page.locator('.voice-live-captions li[data-who="ai"]').filter({hasText:'디스크는 40% 사용 중이에요.'}).waitFor({timeout:10000});
  await page.waitForTimeout(1800);
  expect(state.turns).toHaveLength(1);
  // The server says the owner interrupts although the microphone hears nothing: the call does not stay deaf to later answers.
  await page.evaluate(()=>(window as unknown as {__gemini:{interrupt:()=>void}}).__gemini.interrupt());
  await page.locator('.voice-live-state[data-state="listening"]').waitFor({timeout:5000});
  await page.getByRole('button',{name:'종료'}).click();
 },45000);

 it('tells per turn the model, voice, sample rate, reconnects and times of a Gemini call',async()=>{
  const page=await open(900,{burst:true,gemini:'diagnostics'});
  // The engine itself with its hooks, on the page of the overlay (its fake microphone, socket and routes).
  await page.addScriptTag({type:'module',content:`
   import {createEngine} from '/apps/web/src/voice-live-engines.ts';
   import {Speaker} from '/apps/web/src/voice-live-audio.ts';
   const none=()=>undefined;window.__turns={};
   window.__engine=createEngine('realtime-gemini',{deviceId:'default',speaker:new Speaker(),settings:{vadSensitivity:'medium',pushToTalk:false},
    hooks:{state:none,caption:none,agent:none,error:none,session:none,sessionId:()=>'${session}',turn:(n,turn)=>{window.__turns[n]=turn;}}});
   const start=document.createElement('button');start.textContent='진단 통화 시작';
   start.style.cssText='position:fixed;top:0;left:0;z-index:2147483647';
   start.onclick=()=>{start.remove();window.__engine.start().then(()=>{window.__started=true;},()=>{window.__started=false;});};
   document.body.append(start);`});
  const start=page.getByRole('button',{name:'진단 통화 시작'});
  await start.click();
  const turns=()=>page.evaluate(()=>Object.values((window as unknown as {__turns?:Record<number,Record<string,unknown>>}).__turns??{}));
  await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'__started'))).toBe(true);
  await expect.poll(()=>state.turns.length).toBe(1);
  await expect.poll(turns,{timeout:6000}).toEqual(expect.arrayContaining([expect.objectContaining({engine:'realtime-gemini',model:'gemini-2.5-flash-native-audio-latest',voice:'Kore',sampleRate:24000,deviceRate:expect.any(Number),reconnects:0,firstAudioMs:expect.any(Number),handoverMs:expect.any(Number)})]));
  await page.evaluate(()=>(window as unknown as {__gemini:{reconnect:()=>void}}).__gemini.reconnect());
  await expect.poll(()=>state.reconnects.length).toBe(1);
  await page.evaluate(()=>(window as unknown as {__gemini:{interrupt:()=>void}}).__gemini.interrupt());
  await expect.poll(async()=>(await turns()).at(-1)).toMatchObject({voice:'Kore',reconnects:1});
  // Names and numbers only.
  expect(JSON.stringify(await turns())).not.toMatch(/디스크|확인/);
  await page.evaluate(()=>(window as unknown as {__engine:{stop():void}}).__engine.stop());
 },45000);

 it('sends the last words when the call ends before anything marked them as finished',async()=>{
  const page=await open(900,{burst:true,gemini:'silent'});
  await page.getByLabel(/Gemini Live/).check();
  await page.getByRole('button',{name:'시작'}).click();
  await page.locator('.voice-live-captions li[data-who="user"]').filter({hasText:'디스크 확인해 줘'}).waitFor({timeout:10000});
  await page.locator('.voice-live-state[data-state="listening"]').waitFor({timeout:5000});
  await page.getByRole('button',{name:'종료'}).click();
  await expect.poll(()=>state.turns.map(turn=>turn.text)).toEqual(['디스크 확인해 줘']);
  await page.waitForTimeout(1800);
  expect(state.turns).toHaveLength(1);
 },45000);

 it('tarsus-hangup: keeps the words said before a new sentence when the call ends during that sentence',async()=>{
  const page=await open(900,{burst:'held',gemini:'silent'});
  await page.getByLabel(/Gemini Live/).check();
  await page.getByRole('button',{name:'시작'}).click();
  const said=page.locator('.voice-live-captions li[data-who="user"]');
  await said.filter({hasText:'디스크 확인해 줘'}).waitFor({timeout:10000});
  await page.evaluate(()=>(window as unknown as {__talk:()=>void}).__talk());
  await page.locator('.voice-live-state[data-state="hearing"]').waitFor({timeout:5000});
  await page.evaluate(()=>(window as unknown as {__gemini:{words:(text:string)=>void}}).__gemini.words(' 그리고 전부'));
  await said.filter({hasText:'그리고 전부'}).waitFor({timeout:5000});
  expect(state.turns).toEqual([]);
  await page.getByRole('button',{name:'종료'}).click();
  // Half a sentence is not a request.
  await expect.poll(()=>state.turns.map(turn=>turn.text)).toEqual(['디스크 확인해 줘']);
  await page.waitForTimeout(1800);
  expect(state.turns).toHaveLength(1);
 },45000);

 it('talks with a fake GPT-Live session: the offer goes through the server, a delegation runs the agent and its result is said',async()=>{
  const page=await open(900);
  await page.getByLabel(/GPT-Live/).check();
  await expect.poll(()=>state.puts).toEqual([{engine:'gpt-live'}]);
  await page.locator('.voice-live-cost').waitFor();
  await page.getByRole('button',{name:'시작'}).click();
  await page.locator('.voice-live-captions li[data-who="user"]').filter({hasText:'디스크 확인해 줘'}).waitFor({timeout:10000});
  // The offer went through this server and its answer was applied; no credential reached the page.
  expect(state.connects).toEqual([{engine:'gpt-live',sdp:'v=0\r\no=- fake offer\r\n'}]);
  const gpt=()=>page.evaluate(()=>(window as unknown as {__gpt:{sent:Record<string,unknown>[];answer:string;closed:boolean}}).__gpt);
  expect((await gpt()).answer).toBe('v=0\r\no=- fake answer\r\n');
  await expect.poll(()=>state.turns.length,{timeout:10000}).toBe(1);
  expect(state.transcripts).toEqual([]);
  expect(state.turns[0]).toMatchObject({sessionId:session,text:'디스크 확인해 줘',speak:false,source:'ask_agent',acceptedOnly:true});
  await expect.poll(async()=>(await gpt()).sent.filter(event=>event.type==='session.commentary.append').length,{timeout:10000}).toBe(1);
  const commentary=(await gpt()).sent.find(event=>event.type==='session.commentary.append')!;
  expect(commentary).toMatchObject({delegation_id:null});
  expect(String(commentary.content)).toContain('디스크는 40% 사용 중입니다.');
  await page.locator('.voice-live-captions li[data-who="ai"]').filter({hasText:'디스크는 사십 퍼센트 사용 중이에요.'}).waitFor({timeout:10000});
  expect(await page.locator('#session').innerText()).toBe(session);
  // The time is reported from the start (billed by time).
  expect(state.usage[0]).toMatchObject({usageId:'7a1b2c3d-1111-4222-8333-0000000000aa',ended:false});
  await page.screenshot({path:shots+'/gpt-live-conversation.png'});
  // End: session.close, then the final usage from session.closed is reported and the peer is closed.
  await page.getByRole('button',{name:'종료'}).click();
  await expect.poll(async()=>(await gpt()).closed,{timeout:10000}).toBe(true);
  expect((await gpt()).sent.some(event=>event.type==='session.close')).toBe(true);
  await expect.poll(()=>state.usage.at(-1),{timeout:10000}).toMatchObject({ended:true,seconds:20});
  // Only the events the session allows the page to send.
  for(const event of (await gpt()).sent)expect(['session.commentary.append','session.thinking.append','session.close','session.input_audio.mute','session.input_audio.unmute']).toContain(event.type);
  expect(await page.evaluate(()=>(window as unknown as {__media:{stopped:string[]}}).__media.stopped.length)).toBeGreaterThanOrEqual(1);
 },45000);

 it('pipeline: a spoken utterance is detected, sent as 16 kHz WAV, and the answer is captioned and played sentence by sentence',async()=>{
  const page=await open(900,{burst:true});
  await page.getByRole('button',{name:'시작'}).click();
  await page.locator('.voice-live-captions li[data-who="user"]').filter({hasText:'오늘 일정 알려줘'}).waitFor({timeout:15000});
  await page.locator('.voice-live-captions li[data-who="ai"]').filter({hasText:'오늘은 회의가 두 개 있습니다. 오후 세 시에 시작합니다.'}).waitFor({timeout:10000});
  expect(state.turns).toHaveLength(1);
  const turn=state.turns[0] as {sessionId:string;speak:boolean;source:string;audio:{mimeType:string;data:string}};
  expect(turn).toMatchObject({sessionId:session,speak:true,source:'pipeline'});
  expect(turn.audio.mimeType).toBe('audio/wav');
  const wav=Buffer.from(turn.audio.data,'base64');
  expect(wav.toString('latin1',0,4)).toBe('RIFF');
  expect(wav.readUInt32LE(24)).toBe(16000);
  // About the one second of "speech" plus the 0.4 s kept from before it was detected.
  const seconds=(wav.byteLength-44)/32000;
  expect(seconds).toBeGreaterThan(0.6);
  expect(seconds).toBeLessThan(2.5);
  expect(await page.locator('#session').innerText()).toBe(session);
  await page.locator('.voice-live-state[data-state="listening"]').waitFor({timeout:10000});
  await page.getByRole('button',{name:'종료'}).click();
 },45000);

 it('without server speech the general engine uses the browser: recognition in, browser voice out, with an honest note',async()=>{
  const page=await open(900,{server:{stt:[],tts:null},speech:'fake'});
  const note=page.locator('.voice-live-engine',{hasText:'일반 (모든 모델)'});
  expect(await note.innerText()).toContain('브라우저가 대신 받아씁니다');
  expect(await note.innerText()).toContain('Google');
  expect(await page.locator('[data-browser-stt]').count()).toBe(1);
  expect(await page.locator('[data-sink-note]').innerText()).toContain('시스템 출력');
  const start=page.getByRole('button',{name:'시작',exact:true});
  expect(await start.isEnabled()).toBe(true);
  await start.click();
  await page.waitForFunction(()=>(window as unknown as {__recognitions:{started:boolean}[]}).__recognitions.some(item=>item.started));
  expect(await page.evaluate(()=>(window as unknown as {__recognitions:{lang:string;continuous:boolean}[]}).__recognitions[0]!.lang)).toBe('ko-KR');
  await page.evaluate(()=>(window as unknown as {__recognitions:{say(text:string):void}[]}).__recognitions[0]!.say('오늘 일정 알려줘'));
  await page.getByText('오늘 일정 알려줘').waitFor();
  await page.waitForFunction(()=>(window as unknown as {__spoken:unknown[]}).__spoken.length===2);
  expect(await page.evaluate(()=>(window as unknown as {__spoken:{text:string;lang:string}[]}).__spoken)).toEqual([{text:'오늘은 회의가 두 개 있습니다.',lang:'ko-KR'},{text:'오후 세 시에 시작합니다.',lang:'ko-KR'}]);
  expect(state.turns.at(-1)).toMatchObject({text:'오늘 일정 알려줘',speak:false,source:'pipeline'});
  expect(state.turns.at(-1)!.audio).toBeUndefined();
  await page.getByText('오후 세 시에 시작합니다.').first().waitFor();
  await page.getByRole('button',{name:'종료'}).click();
 },45000);

 it('waits for the final words before running in the main conversation, even with the old early-start setting',async()=>{
  const page=await open(900,{server:{stt:[],tts:null},speech:'fake',legacyEarlyStart:true});
  await page.getByRole('button',{name:'시작',exact:true}).click();
  await page.waitForFunction(()=>(window as unknown as {__recognitions:{started:boolean}[]}).__recognitions.some(item=>item.started));
  const say=(text:string,isFinal:boolean)=>page.evaluate(([value,final])=>(window as unknown as {__recognitions:{say(text:string,isFinal:boolean):void}[]}).__recognitions[0]!.say(value as string,final as boolean),[text,isFinal] as const);
  await say('오늘 일정하고 회의 시간 알려주고 장소도',false);
  await page.waitForTimeout(200);
  expect(state.early).toEqual([]);
  expect(state.turns).toEqual([]);
  await say('오늘 일정하고 회의 시간 알려주고 장소도 알려줘',true);
  await expect.poll(()=>state.turns).toEqual([expect.objectContaining({sessionId:session,text:'오늘 일정하고 회의 시간 알려주고 장소도 알려줘',source:'pipeline'})]);
  expect(state.turns[0]!.early).toBeUndefined();
  expect(state.early).toEqual([]);
  await page.getByRole('button',{name:'종료'}).click();
 },45000);

 it('keeps two finished pipeline requests in order even when the first has not been accepted',async()=>{
  const page=await open(900,{server:{stt:[],tts:null},speech:'fake',delayPipeline:true});
  await page.getByRole('button',{name:'시작',exact:true}).click();
  await page.waitForFunction(()=>(window as unknown as {__recognitions:{started:boolean}[]}).__recognitions.some(item=>item.started));
  const say=(text:string)=>page.evaluate(value=>(window as unknown as {__recognitions:{say(text:string):void}[]}).__recognitions[0]!.say(value),text);
  await say('첫 번째 일정 알려줘');
  await expect.poll(()=>state.turns.length).toBe(1);
  await say('두 번째 일정 알려줘');
  expect(state.turns.map(turn=>turn.text)).toEqual(['첫 번째 일정 알려줘']);
  await expect.poll(()=>state.turns.map(turn=>turn.text),{timeout:4000}).toEqual(['첫 번째 일정 알려줘','두 번째 일정 알려줘']);
  await page.getByRole('button',{name:'종료'}).click();
 },45000);

 it('tarsus-voice: starts listening before the initial main journal poll resolves',async()=>{
  const page=await open(900,{server:{stt:[],tts:null},speech:'fake'});
  const {promise,resolve}=Promise.withResolvers<void>();let polling=false;
  await page.route('**/api/native-agent/voice/live/updates?*',async route=>{polling=true;await promise;await route.fallback();},{times:1});
  try{
   await page.getByRole('button',{name:'시작',exact:true}).click();
   await expect.poll(()=>polling).toBe(true);
   await page.waitForFunction(()=>Reflect.get(window,'__recognitions').some((item:{started:boolean})=>item.started),{},{timeout:4000});
   await page.evaluate(()=>Reflect.get(window,'__recognitions')[0].say('회의 일정 알려줘'));
   await expect.poll(()=>state.turns.map(turn=>turn.text)).toEqual(['회의 일정 알려줘']);
   await page.getByRole('button',{name:'종료'}).click();
  }finally{resolve();}
 },45000);

 it('tarsus-voice: rearms capture while a slow server transcript is pending, but submits the next finalized audio only once and in order',async()=>{
  const {promise,resolve}=Promise.withResolvers<void>();
  const page=await open(900,{pushToTalk:true,holdFirstAudio:promise});
  try{
   await page.getByRole('button',{name:'시작',exact:true}).click();
   await page.locator('.voice-live-state[data-state="listening"]').waitFor();
   // Deliver enough fake audio for a valid turn, then finalize it by releasing push-to-talk.
   const utterance=async()=>{
    await page.keyboard.down('Space');
    await page.locator('.voice-live-state[data-state="hearing"]').waitFor();
    await page.waitForTimeout(500);
    await page.keyboard.up('Space');
   };
   await utterance();
   await expect.poll(()=>state.turns.length).toBe(1);
   await utterance();
   await page.locator('.voice-live-state[data-state="thinking"]').waitFor();
   expect(state.turns).toHaveLength(1);
   resolve();
   await expect.poll(()=>state.turns.length).toBe(2);
   expect(state.turns.map(turn=>turn.audio)).toEqual([expect.any(Object),expect.any(Object)]);
   expect(new Set(state.turns.map(turn=>turn.idempotencyKey)).size).toBe(2);
   await page.locator('.voice-live-state[data-state="listening"]').waitFor();
   await page.getByRole('button',{name:'종료'}).click();
   expect(state.turns).toHaveLength(2);
  }finally{resolve();}
 },45000);

 describe('several requests in a row',()=>{
  type Words={text:string}|{status:number;code:string;message:string};
  const say=async(page:Page)=>{
   await page.keyboard.down('Space');
   await page.locator('.voice-live-state[data-state="hearing"]').waitFor();
   await page.waitForTimeout(500);
   await page.keyboard.up('Space');
   await page.locator('.voice-live-state:not([data-state="hearing"])').waitFor();
  };
  /** Push-to-talk with server speech. The first request is held in its own turn; `words[n]` answer the ones said after it. */
  async function talk(words:(Promise<Words>|Words)[]){
   const page=await open(900,{pushToTalk:true}),head=Promise.withResolvers<void>(),seen={asked:0,busy:0,peak:0,order:[] as number[]};
   await page.route('**/api/native-agent/voice/live/transcribe',async route=>{
    const body=route.request().postDataJSON() as {audio:{mimeType:string}},n=seen.asked++;
    expect(Object.keys(body)).toEqual(['audio']);expect(body.audio.mimeType).toBe('audio/wav');expect(route.request().headers()['x-agent-os-csrf']).toBe('t');
    seen.peak=Math.max(seen.peak,++seen.busy);
    const answer=await words[n]!;seen.busy--;seen.order.push(n);
    return 'text' in answer?route.fulfill({json:answer}):route.fulfill({status:answer.status,json:{error:{code:answer.code,message:answer.message}}});
   });
   await page.route('**/api/native-agent/voice/live/turn',async route=>{
    const body=route.request().postDataJSON() as Record<string,unknown>,n=state.turns.push(body);
    if(n===1)await head.promise;
    const lines=[...body.audio?[{type:'transcript',text:'소리로 온 말 '+n}]:[],{type:'session',sessionId:session,created:false},{type:'run',runId:'7a1b2c3d-1111-4222-8333-'+String(n).padStart(12,'0'),steered:false},{type:'final',state:'succeeded',text:'했습니다.'}];
    return route.fulfill({status:200,contentType:'application/x-ndjson',body:lines.map(line=>JSON.stringify(line)).join('\n')+'\n'});
   });
   await page.getByRole('button',{name:'시작',exact:true}).click();
   await page.locator('.voice-live-state[data-state="listening"]').waitFor();
   return {page,head,seen};
  }
  const handed=()=>state.turns.map(turn=>turn.text??'(소리)');
  const keysOnce=()=>expect(new Set(state.turns.map(turn=>turn.idempotencyKey)).size).toBe(state.turns.length);

  it('tarsus-voice: recognises later ones meanwhile, at most two, and hands over in the order they were said',async()=>{
   const slow=Promise.withResolvers<Words>(),{page,head,seen}=await talk([slow.promise,{text:'그거 말고 내일 일정'},{text:'아까 말한 건 취소해'}]);
   for(let n=0;n<4;n++)await say(page);
   // The third and fourth are known before the second; nothing passes the first, nor then the second.
   await expect.poll(()=>seen.order).toEqual([1,2]);
   expect(handed()).toEqual(['(소리)']);
   head.resolve();await page.waitForTimeout(400);
   expect(handed()).toEqual(['(소리)']);
   slow.resolve({text:'회의 자료 정리해 줘'});
   await expect.poll(handed,{timeout:8000}).toEqual(['(소리)','회의 자료 정리해 줘','그거 말고 내일 일정','아까 말한 건 취소해']);
   keysOnce();expect(seen.peak).toBe(2);
   // Speaking again cut only the playback of the earlier ones; the last one is captioned and answered aloud.
   expect(state.turns.map(turn=>[turn.speak,turn.acceptedOnly??false])).toEqual([[true,false],[false,true],[false,true],[true,false]]);
   await page.locator('.voice-live-captions li[data-who="user"]').filter({hasText:'아까 말한 건 취소해'}).waitFor();
   await page.waitForTimeout(500);expect(state.turns).toHaveLength(4);
   await page.getByRole('button',{name:'종료'}).click();
  },45000);

  it('tarsus-voice: a failed one is told and skipped; one the server had no place for goes as sound in its own turn',async()=>{
   const {page,head}=await talk([{status:422,code:'voice_failed',message:'음성을 글자로 바꾸지 못했습니다 (시험).'},{status:429,code:'rate_limited',message:'동시에 받아쓸 수 있는 수를 넘었습니다.'},{text:'마지막 요청'}]);
   for(let n=0;n<4;n++)await say(page);
   expect(handed()).toEqual(['(소리)']);
   head.resolve();
   await expect.poll(handed,{timeout:8000}).toEqual(['(소리)','(소리)','마지막 요청']);
   keysOnce();
   await page.getByText('음성을 글자로 바꾸지 못했습니다 (시험).').waitFor();
   expect(await page.getByText('동시에 받아쓸 수 있는 수를 넘었습니다.').count()).toBe(0);
   await page.getByRole('button',{name:'종료'}).click();
  },45000);

  it('tarsus-voice: hanging up keeps the finished requests, once and in order',async()=>{
   const slow=Promise.withResolvers<Words>(),{page,head}=await talk([slow.promise,{text:'셋째 요청'}]);
   for(let n=0;n<3;n++)await say(page);
   await page.getByRole('button',{name:'종료'}).click();
   await page.getByRole('button',{name:'시작',exact:true}).waitFor();
   head.resolve();slow.resolve({text:'둘째 요청'});
   await expect.poll(handed,{timeout:8000}).toEqual(['(소리)','둘째 요청','셋째 요청']);
   await page.waitForTimeout(500);expect(state.turns).toHaveLength(3);keysOnce();
  },45000);

  it('tarsus-voice: asks again under the same key when the connection fails before the acceptance is heard',async()=>{
   const page=await open(900,{server:{stt:[],tts:null},speech:'fake'}),keys:unknown[]=[];
   await page.route('**/api/native-agent/voice/live/turn',async route=>{
    keys.push((route.request().postDataJSON() as {idempotencyKey:string}).idempotencyKey);
    return keys.length===1?route.abort('connectionreset'):route.fallback();
   });
   await page.getByRole('button',{name:'시작',exact:true}).click();
   await page.waitForFunction(()=>Reflect.get(window,'__recognitions').some((item:{started:boolean})=>item.started));
   const words=(text:string)=>page.evaluate(value=>Reflect.get(window,'__recognitions')[0].say(value),text);
   await words('첫 번째 일정 알려줘');await expect.poll(()=>keys.length).toBe(1);await words('두 번째 일정 알려줘');
   await expect.poll(()=>keys.length,{timeout:5000}).toBe(3);
   expect(keys[1]).toBe(keys[0]);expect(keys[2]).not.toBe(keys[0]);
   expect(handed()).toEqual(['첫 번째 일정 알려줘','두 번째 일정 알려줘']);
   await page.waitForTimeout(1000);expect(keys).toHaveLength(3);
   await page.getByRole('button',{name:'종료'}).click();
  },45000);
 });

 it('says so when neither the server nor the browser can recognise or speak',async()=>{
  const page=await open(900,{server:{stt:[],tts:null},speech:'none'});
  const row=page.locator('.voice-live-engine',{hasText:'일반 (모든 모델)'});
  expect(await row.innerText()).toContain('음성 인식·음성 읽기 기능이 AgentOS에도 이 브라우저에도 없습니다');
  expect(await row.innerText()).toContain('메인에 글로 보내는 것은 됩니다');
  expect(await page.getByRole('button',{name:'시작',exact:true}).isDisabled()).toBe(true);
 },45000);

 it('keeps the server speech when it exists (no browser note)',async()=>{
  const page=await open(900,{speech:'fake'});
  expect(await page.locator('.voice-live-engine',{hasText:'일반 (모든 모델)'}).innerText()).not.toContain('브라우저');
  expect(await page.locator('[data-browser-stt],[data-sink-note]').count()).toBe(0);
 },45000);
});
