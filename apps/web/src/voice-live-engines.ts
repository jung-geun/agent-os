import {VoiceLiveToken,VoiceLiveTurnEvent,type VoiceLiveEngine,type VoiceLiveSettings} from '@agent-os/contracts/voice-live';
import {api,ApiError} from './api.ts';
import {BrowserListener,MicInput,Speaker} from './voice-live-audio.ts';
import {concatFloat,downsample,encodeWav,floatTo16,fromBase64,geminiActions,geminiAudio,geminiInject,geminiToolResponse,LineReader,LiveToolBridge,openAiActions,openAiFunctionOutput,openAiInject,pcm16Base64ToFloat,rms,SampleRing,toBase64,vadConfig,vadInit,vadStep,type AgentTurnResult,type RealtimeAction,type VadState} from './voice-live-model.ts';

/*
 * The three engines of the live voice mode behind one interface:
 *  - pipeline: microphone → voice activity detector → one utterance (16 kHz WAV) → /voice/live/turn (server speech-to-text → the chat
 *    session's agent → reply sentences with audio) → played in order; works with any agent model, subscriptions included.
 *  - realtime-openai: WebRTC straight to OpenAI Realtime with a one-minute client secret; the model's ask_agent / get_status calls run the
 *    AgentOS agent through /voice/live/turn.
 *  - realtime-gemini: WebSocket straight to Gemini Live with a one-use ephemeral token, PCM 16 kHz up and 24 kHz down; same functions.
 */

export type LiveState='connecting'|'listening'|'hearing'|'thinking'|'working'|'speaking';
export interface EngineHooks {
 state(state:LiveState):void;
 /** `delta` adds to the open caption of `who`; `final` sets it and closes it. */
 caption(who:'user'|'ai',text:string,how:'delta'|'final'):void;
 /** What the AgentOS agent is doing now (null when it is not working). */
 agent(status:string|null):void;
 error(message:string):void;
 /** A turn created the chat session (the first message of a new conversation). */
 session(id:string):void;
 sessionId():string|null;
}
export interface LiveEngine {
 start():Promise<void>;
 stop():void;
 setMuted(muted:boolean):void;
 /** Push-to-talk: `down` while the key or button is held. */
 setTalking(down:boolean):void;
 /** The microphone level (0..1) for the meter. */
 level():number;
}
export interface EngineOptions {
 deviceId:string;speaker:Speaker;settings:VoiceLiveSettings;hooks:EngineHooks;
 /** The "일반" engine: where speech is recognised and spoken (default: the server both ways) and in which language the browser does it. */
 plan?:{stt:'server'|'browser'|null;tts:'server'|'browser'|null};language?:string;
}

let csrf:string|null|undefined;
async function csrfToken(){
 if(csrf===undefined)csrf=(await api<{csrfToken:string|null}>('/api/owner/session')).csrfToken;
 return csrf;
}
export interface TurnBody {sessionId:string|null;text?:string;audio?:{data:string;mimeType:string};speak:boolean;idempotencyKey:string;source:'pipeline'|'ask_agent';context?:string}
/**
 * One spoken turn through the server: streams the NDJSON events to `onEvent` and returns the run's final state and text. A refusal
 * before the stream (no speech backend, nothing heard) throws an ApiError with the server's code.
 */
export async function runAgentTurn(body:TurnBody,onEvent:(event:VoiceLiveTurnEvent)=>void,signal?:AbortSignal):Promise<AgentTurnResult>{
 const token=await csrfToken();
 const response=await fetch('/api/native-agent/voice/live/turn',{method:'POST',credentials:'same-origin',signal,
  headers:{'content-type':'application/json',...token?{'x-agent-os-csrf':token}:{}},body:JSON.stringify(body)});
 if(!response.ok){
  if(response.status===401||response.status===403)csrf=undefined;
  const value=await response.json().catch(()=>({})) as {error?:{code?:string;message?:string};message?:string;code?:string};
  throw new ApiError(value.error?.code??value.code??'request_failed',value.error?.message??value.message??'라이브 음성 요청이 거절되었습니다 ('+response.status+').',response.status);
 }
 if(!response.body)throw new Error('응답 스트림이 없습니다.');
 const reader=response.body.getReader(),decoder=new TextDecoder(),lines=new LineReader();
 let result:AgentTurnResult|null=null,failure:string|null=null;
 const handle=(line:string)=>{
  let parsed;try{parsed=VoiceLiveTurnEvent.safeParse(JSON.parse(line));}catch{return;}
  if(!parsed.success)return;
  const event=parsed.data;
  if(event.type==='final')result={state:event.state,text:event.text};
  if(event.type==='error')failure=event.message;
  onEvent(event);
 };
 for(;;){
  const {done,value}=await reader.read();
  if(done)break;
  for(const line of lines.push(decoder.decode(value,{stream:true})))handle(line);
 }
 for(const line of lines.end())handle(line);
 if(failure)throw new Error(failure);
 return result??{state:'unknown',text:''};
}

const isAbort=(reason:unknown)=>reason instanceof DOMException&&reason.name==='AbortError';
const message=(reason:unknown)=>reason instanceof Error?reason.message:String(reason);

/** The ask_agent function of both realtime engines, through the turn route (text only: the realtime model speaks). */
function agentBridge(hooks:EngineHooks,onLate:(text:string)=>void,signal:AbortSignal){
 return new LiveToolBridge(async(request,context,onStatus)=>runAgentTurn(
  {sessionId:hooks.sessionId(),text:request,speak:false,source:'ask_agent',idempotencyKey:crypto.randomUUID(),...context?{context}:{}},
  event=>{if(event.type==='session'&&event.created)hooks.session(event.sessionId);if(event.type==='status')onStatus(event.text);},signal),
 {onStatus:status=>hooks.agent(status),onLate});
}

export class PipelineEngine implements LiveEngine {
 private mic:MicInput|null=null;
 private vad:VadState=vadInit();
 private ring:SampleRing|null=null;
 private chunks:Float32Array[]=[];
 private capturing=false;private talking=false;private stopped=false;
 private turn:AbortController|null=null;
 private working:string|null=null;
 private rate=48000;
 constructor(private readonly options:EngineOptions){}
 private listener:BrowserListener|null=null;
 private get browserStt(){return this.options.plan?.stt==='browser';}
 private get browserTts(){return this.options.plan?.tts==='browser';}
 private get lang(){return this.options.language??'ko-KR';}
 async start(){
  this.options.hooks.state('connecting');
  // Browser recognition listens on the browser's own microphone; this stream only drives the level meter (no sample frames needed).
  this.mic=await MicInput.open(this.options.deviceId,!this.browserStt);
  if(this.stopped){this.mic.close();return;}
  this.options.speaker.onSpeaking=()=>this.refresh();
  if(this.browserStt){
   const hooks=this.options.hooks;
   this.listener=new BrowserListener(this.lang,{
    interim:()=>{if(!this.capturing){this.capturing=true;this.refresh();}},
    final:text=>{this.capturing=false;this.interrupt();hooks.caption('user',text,'final');void this.send({text});},
    error:value=>{this.capturing=false;hooks.error(value);this.refresh();},
   });
   if(!this.options.settings.pushToTalk)this.listener.start();
  }else this.mic.onFrame((frame,rate)=>this.frame(frame,rate));
  this.refresh();
 }
 /** Browser recognition does not run while the assistant speaks (it would hear itself); it resumes afterwards. */
 private syncListener(){
  if(!this.listener||this.options.settings.pushToTalk||this.muted)return;
  if(this.options.speaker.speaking){if(this.listener.active)this.listener.abort();}
  else if(!this.listener.active)this.listener.start();
 }
 private muted=false;
 private refresh(){
  if(this.stopped)return;
  this.syncListener();
  const state:LiveState=this.capturing?'hearing':this.options.speaker.speaking?'speaking':this.turn?(this.working?'working':'thinking'):'listening';
  this.options.hooks.state(state);
 }
 private frame(frame:Float32Array,rate:number){
  if(this.stopped)return;
  if(rate!==this.rate||!this.ring){this.rate=rate;this.ring=new SampleRing(Math.round(rate*0.4));}
  if(this.options.settings.pushToTalk){
   if(this.talking)this.chunks.push(frame);else this.ring.push(frame);
   return;
  }
  const config=vadConfig(this.options.settings.vadSensitivity,this.options.speaker.speaking);
  const step=vadStep(this.vad,rms(frame),performance.now(),config);
  this.vad=step.state;
  if(step.event==='start'){
   // Barge-in: speaking over the assistant stops it and this becomes the next request.
   this.interrupt();
   this.capturing=true;this.chunks=[this.ring.take(),frame];this.refresh();return;
  }
  if(this.capturing)this.chunks.push(frame);else this.ring.push(frame);
  if(step.event==='end')this.finish();
 }
 private interrupt(){
  if(this.options.speaker.speaking||this.turn){this.turn?.abort();this.turn=null;this.working=null;this.options.speaker.stop();this.options.hooks.agent(null);}
 }
 private finish(){
  if(this.browserStt){this.listener?.stop();this.capturing=false;this.refresh();return;}
  const samples=concatFloat(this.chunks);
  this.chunks=[];this.capturing=false;
  if(samples.length<this.rate*0.3){this.refresh();return;}
  const wav=encodeWav(floatTo16(downsample(samples,this.rate,16000)),16000);
  void this.send({audio:{data:toBase64(wav),mimeType:'audio/wav'}});
 }
 private async send(input:{audio:{data:string;mimeType:string}}|{text:string}){
  const controller=new AbortController();this.turn=controller;this.working=null;this.refresh();
  const hooks=this.options.hooks;
  try{
   await runAgentTurn({sessionId:hooks.sessionId(),...input,speak:!this.browserTts,source:'pipeline',idempotencyKey:crypto.randomUUID()},event=>{
    if(controller.signal.aborted)return;
    switch(event.type){
     case 'transcript':hooks.caption('user',event.text,'final');break;
     case 'session':if(event.created)hooks.session(event.sessionId);break;
     case 'status':this.working=event.text;hooks.agent(event.text);break;
     case 'sentence':hooks.caption('ai',event.text+' ','delta');if(this.browserTts)void this.options.speaker.speakBrowser(event.text,this.lang);break;
     case 'audio':void this.options.speaker.enqueue(new Blob([fromBase64(event.data) as Uint8Array<ArrayBuffer>],{type:event.mimeType}));break;
     case 'final':hooks.caption('ai','','final');hooks.agent(null);break;
     default:break;
    }
    this.refresh();
   },controller.signal);
  }catch(reason){
   if(!isAbort(reason)&&!controller.signal.aborted&&!(reason instanceof ApiError&&reason.code==='voice_empty'))hooks.error(message(reason));
  }finally{
   if(this.turn===controller){this.turn=null;this.working=null;hooks.agent(null);}
   this.refresh();
  }
 }
 setMuted(muted:boolean){
  this.mic?.setMuted(muted);this.muted=muted;
  if(muted){this.listener?.abort();}else this.syncListener();
  if(muted&&this.capturing){this.chunks=[];this.capturing=false;this.vad=vadInit();this.refresh();}
 }
 setTalking(down:boolean){
  if(!this.options.settings.pushToTalk||down===this.talking)return;
  this.talking=down;
  if(this.browserStt){
   if(down){this.interrupt();this.capturing=true;this.listener?.start();this.refresh();}
   else this.finish();
   return;
  }
  if(down){this.interrupt();this.capturing=true;this.chunks=this.ring?[this.ring.take()]:[];this.refresh();}
  else this.finish();
 }
 level(){return this.mic?.level()??0;}
 stop(){
  this.stopped=true;this.turn?.abort();this.turn=null;this.listener?.abort();this.listener=null;
  this.mic?.close();this.mic=null;
  this.options.speaker.onSpeaking=null;this.options.speaker.stop();
 }
}

abstract class RealtimeBase implements LiveEngine {
 protected mic:MicInput|null=null;
 protected stopped=false;
 protected talking=false;
 protected muted=false;
 protected readonly controller=new AbortController();
 protected readonly bridge:LiveToolBridge;
 private answered=new Set<string>();
 private said:{user:string;ai:string}={user:'',ai:''};
 constructor(protected readonly options:EngineOptions){
  this.bridge=agentBridge(options.hooks,text=>this.inject(text),this.controller.signal);
  options.speaker.onSpeaking=on=>{if(!this.stopped)options.hooks.state(on?'speaking':this.bridge.busy?'working':'listening');};
 }
 abstract start():Promise<void>;
 protected abstract inject(text:string):void;
 protected abstract answer(callId:string,name:string,output:unknown):void;
 protected async token(engine:Exclude<VoiceLiveEngine,'pipeline'>){
  return VoiceLiveToken.parse(await api('/api/native-agent/voice/live/token',{engine}));
 }
 /** The microphone track is on only while not muted and, in push-to-talk, while the key is held. */
 protected applyMic(){this.mic?.setMuted(this.muted||this.options.settings.pushToTalk&&!this.talking);}
 protected act(action:RealtimeAction){
  const hooks=this.options.hooks;
  switch(action.kind){
   case 'ready':hooks.state('listening');break;
   case 'user_transcript':
    hooks.caption('user',action.text,action.final?'final':'delta');
    if(action.final)this.bridge.note('user',action.text);else this.said.user+=action.text;
    break;
   case 'assistant_transcript':
    hooks.caption('ai',action.text,action.final?'final':'delta');
    if(action.final)this.bridge.note('assistant',action.text);else this.said.ai+=action.text;
    break;
   case 'user_speaking':this.options.speaker.stop();hooks.state('hearing');break;
   case 'assistant_speaking':hooks.state(action.on?'speaking':this.bridge.busy?'working':'listening');break;
   case 'interrupted':this.options.speaker.stop();hooks.state('hearing');break;
   case 'turn_complete':
    // Engines that only stream deltas (Gemini) close their captions here.
    if(this.said.user){this.bridge.note('user',this.said.user);hooks.caption('user','','final');}
    if(this.said.ai){this.bridge.note('assistant',this.said.ai);hooks.caption('ai','','final');}
    this.said={user:'',ai:''};
    break;
   case 'audio':this.options.speaker.playPcm(pcm16Base64ToFloat(action.data),action.rate);break;
   case 'function_call':{
    if(this.answered.has(action.callId))break;
    this.answered.add(action.callId);
    hooks.state('working');
    void this.bridge.call(action.name,action.args).then(output=>{if(!this.stopped)this.answer(action.callId,action.name,output);});
    break;
   }
   case 'error':hooks.error(action.message);break;
  }
 }
 setMuted(muted:boolean){this.muted=muted;this.applyMic();}
 setTalking(down:boolean){if(!this.options.settings.pushToTalk||down===this.talking)return;this.talking=down;this.applyMic();this.talked(down);}
 protected talked(_down:boolean){}
 level(){return this.mic?.level()??0;}
 stop(){this.stopped=true;this.controller.abort();this.mic?.close();this.mic=null;this.options.speaker.onSpeaking=null;this.options.speaker.stop();}
}

export class OpenAiRealtimeEngine extends RealtimeBase {
 private peer:RTCPeerConnection|null=null;
 private channel:RTCDataChannel|null=null;
 async start(){
  const hooks=this.options.hooks;
  hooks.state('connecting');
  const token=await this.token('realtime-openai');
  if(token.engine!=='realtime-openai')throw new Error('잘못된 연결 정보');
  this.mic=await MicInput.open(this.options.deviceId,false);
  this.applyMic();
  const peer=new RTCPeerConnection();this.peer=peer;
  peer.ontrack=event=>this.options.speaker.attachStream(event.streams[0]??new MediaStream([event.track]));
  for(const track of this.mic.stream.getAudioTracks())peer.addTrack(track,this.mic.stream);
  const channel=peer.createDataChannel('oai-events');this.channel=channel;
  channel.onmessage=event=>{try{for(const action of openAiActions(JSON.parse(String(event.data)) as Record<string,unknown>))this.act(action);}catch{/* not JSON */}};
  channel.onopen=()=>hooks.state('listening');
  peer.onconnectionstatechange=()=>{if(!this.stopped&&(peer.connectionState==='failed'||peer.connectionState==='disconnected'))hooks.error('OpenAI 실시간 연결이 끊겼습니다.');};
  const offer=await peer.createOffer();
  await peer.setLocalDescription(offer);
  // https://developers.openai.com/api/docs/guides/realtime-webrtc — the browser posts its SDP with the ephemeral key.
  const response=await fetch(token.callsUrl,{method:'POST',body:offer.sdp??'',headers:{authorization:'Bearer '+token.clientSecret,'content-type':'application/sdp'},signal:this.controller.signal});
  if(!response.ok)throw new Error('OpenAI Realtime 연결을 만들지 못했습니다 (HTTP '+response.status+').');
  await peer.setRemoteDescription({type:'answer',sdp:await response.text()});
 }
 private send(events:readonly unknown[]){if(this.channel?.readyState==='open')for(const event of events)this.channel.send(JSON.stringify(event));}
 protected inject(text:string){this.send(openAiInject(text));}
 protected answer(callId:string,_name:string,output:unknown){this.send(openAiFunctionOutput(callId,output));}
 stop(){super.stop();try{this.channel?.close();}catch{/* closed */}this.peer?.close();this.peer=null;this.channel=null;}
}

export class GeminiLiveEngine extends RealtimeBase {
 private socket:WebSocket|null=null;
 private ready=false;
 async start(){
  const hooks=this.options.hooks;
  hooks.state('connecting');
  const token=await this.token('realtime-gemini');
  if(token.engine!=='realtime-gemini')throw new Error('잘못된 연결 정보');
  this.mic=await MicInput.open(this.options.deviceId,true);
  this.applyMic();
  this.mic.onFrame((frame,rate)=>{
   if(!this.ready||this.socket?.readyState!==WebSocket.OPEN)return;
   this.socket.send(JSON.stringify(geminiAudio(toBase64(new Uint8Array(floatTo16(downsample(frame,rate,16000)).buffer)))));
  });
  // Ephemeral tokens go on the constrained endpoint as access_token (googleapis/js-genai src/live.ts).
  const socket=new WebSocket(token.wsUrl+'?access_token='+encodeURIComponent(token.token));this.socket=socket;
  await new Promise<void>((resolve,reject)=>{
   socket.onopen=()=>{socket.send(JSON.stringify({setup:token.setup}));resolve();};
   socket.onerror=()=>reject(new Error('Gemini Live에 연결하지 못했습니다.'));
  });
  socket.onmessage=event=>void this.receive(event.data);
  socket.onclose=event=>{this.ready=false;if(!this.stopped)hooks.error('Gemini Live 연결이 끊겼습니다'+(event.reason?': '+event.reason:' ('+event.code+')')+'.');};
 }
 private async receive(data:unknown){
  const text=typeof data==='string'?data:data instanceof Blob?await data.text():data instanceof ArrayBuffer?new TextDecoder().decode(data):'';
  let message:Record<string,unknown>;
  try{message=JSON.parse(text) as Record<string,unknown>;}catch{return;}
  for(const action of geminiActions(message)){
   if(action.kind==='ready')this.ready=true;
   this.act(action);
  }
 }
 private send(value:unknown){if(this.socket?.readyState===WebSocket.OPEN)this.socket.send(JSON.stringify(value));}
 protected inject(text:string){this.send(geminiInject(text));}
 protected answer(callId:string,name:string,output:unknown){this.send(geminiToolResponse(callId,name,output));}
 protected talked(down:boolean){if(!down)this.send({realtimeInput:{audioStreamEnd:true}});}
 stop(){super.stop();this.ready=false;try{this.socket?.close();}catch{/* closed */}this.socket=null;}
}

export function createEngine(engine:VoiceLiveEngine,options:EngineOptions):LiveEngine{
 return engine==='realtime-openai'?new OpenAiRealtimeEngine(options):engine==='realtime-gemini'?new GeminiLiveEngine(options):new PipelineEngine(options);
}
