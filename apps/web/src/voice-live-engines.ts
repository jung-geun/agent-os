import {VoiceLiveConnect,VoiceLiveEarly,VoiceLiveToken,VoiceLiveTranscript,VoiceLiveTurnEvent,type VoiceLiveEngine,type VoiceLiveSettings} from '@agent-os/contracts/voice-live';
import {api,ApiError} from './api.ts';
import {BrowserListener,MicInput,Speaker} from './voice-live-audio.ts';
import {commentaryChunks,concatFloat,delegationRequest,downsample,earlyLength,encodeWav,floatTo16,fromBase64,geminiActions,geminiAudio,geminiInject,geminiToolResponse,gptLiveActions,gptLiveAppend,gptLiveClose,LineReader,LiveToolBridge,openAiActions,openAiFunctionOutput,openAiInject,pcm16Base64ToFloat,rms,SampleRing,toBase64,TranscriptBatch,TranscriptLines,vadConfig,vadInit,vadStep,type AgentTurnResult,type GptLiveAction,type RealtimeAction,type TranscriptLine,type VadState} from './voice-live-model.ts';

/*
 * The three engines of the live voice mode behind one interface:
 *  - pipeline: microphone → voice activity detector → one utterance (16 kHz WAV) → /voice/live/turn (server speech-to-text → the chat
 *    session's agent → reply sentences with audio) → played in order; works with any agent model, subscriptions included.
 *  - realtime-openai: WebRTC straight to OpenAI Realtime with a one-minute client secret; the model's ask_agent / get_status calls run the
 *    AgentOS agent through /voice/live/turn.
 *  - realtime-gemini: WebSocket straight to Gemini Live with a one-use ephemeral token, PCM 16 kHz up and 24 kHz down; same functions.
 *  - gpt-live: WebRTC to OpenAI GPT-Live (full duplex: it listens while it speaks and handles interruptions itself). The SDP offer goes
 *    through /voice/live/connect (the server creates the session with the API key). Client delegation: on session.delegation.created
 *    the request is taken from the transcript, the AgentOS agent runs it through /voice/live/turn, and its result goes back with
 *    session.commentary.append (progress quietly with session.thinking.append).
 * Realtime engines report their session time (/voice/live/usage, billed by time) and record what was said in the chat as text
 * (/voice/live/transcript, when recordTranscripts is on). The pipeline can start the agent before the owner finishes ("말하는 도중
 * 시작", /voice/live/early): a held, read-only run on the words so far that the final words continue or take back.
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
export interface TurnBody {sessionId:string|null;text?:string;audio?:{data:string;mimeType:string};speak:boolean;idempotencyKey:string;source:'pipeline'|'ask_agent';context?:string;early?:{runId:string;text:string}}
/** An owner POST that may outlive the page (keepalive: the last usage report and transcript as the call ends). */
async function postOwner(path:string,body:unknown,keepalive=false):Promise<unknown>{
 if(!keepalive)return api(path,body);
 const token=await csrfToken();
 const response=await fetch(path,{method:'POST',credentials:'same-origin',keepalive:true,headers:{'content-type':'application/json',...token?{'x-agent-os-csrf':token}:{}},body:JSON.stringify(body)});
 return response.ok?response.json().catch(()=>null):null;
}
/** A realtime session's time for the usage record: at connect, every 30 s, and at the end (GPT-Live with the provider's seconds). */
class UsageReporter {
 private timer:ReturnType<typeof setInterval>|null=null;private seconds:number|undefined;private done=false;private begun=false;
 constructor(private readonly usageId:string|undefined){}
 private send(ended=false){
  if(!this.usageId||this.done)return;
  if(ended)this.done=true;
  void postOwner('/api/native-agent/voice/live/usage',{usageId:this.usageId,...this.seconds!==undefined?{seconds:Math.round(this.seconds)}:{},ended},ended).catch(()=>undefined);
 }
 start(){if(this.begun||this.done)return;this.begun=true;this.send();this.timer=setInterval(()=>this.send(),30_000);}
 provider(seconds:number){this.seconds=Math.max(this.seconds??0,seconds);}
 /** The last report; nothing when the session never connected (it is not counted then). */
 end(seconds?:number|null){if(typeof seconds==='number')this.provider(seconds);if(this.timer)clearInterval(this.timer);this.timer=null;if(this.begun)this.send(true);}
}
/** What was said with a realtime voice model, recorded in the chat in batches (and before each agent request, so the order holds). */
class TranscriptRecorder {
 private readonly batch=new TranscriptBatch();private sending:Promise<void>=Promise.resolve();
 constructor(private readonly engine:'realtime-openai'|'realtime-gemini'|'gpt-live',private readonly hooks:EngineHooks,private readonly enabled:boolean){}
 add(lines:readonly TranscriptLine[]){if(this.enabled)this.batch.add(lines,Date.now());}
 tick(){if(this.batch.due(Date.now()))void this.flush();}
 flush(keepalive=false):Promise<void>{
  const lines=this.batch.take();
  if(!lines.length)return this.sending;
  this.sending=this.sending.then(async()=>{
   try{
    const value=VoiceLiveTranscript.safeParse(await postOwner('/api/native-agent/voice/live/transcript',{sessionId:this.hooks.sessionId(),engine:this.engine,idempotencyKey:crypto.randomUUID(),lines},keepalive));
    if(value.success&&value.data.created&&value.data.sessionId)this.hooks.session(value.data.sessionId);
   }catch{/* a record that could not be written is not worth interrupting the call */}
  });
  return this.sending;
 }
}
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

/**
 * "말하는 도중 시작" of one utterance: the held run started on the words so far (/voice/live/early). The final turn continues it
 * (early in the turn body) or the server takes it back; an utterance that ends without a turn (too short, barge-in, end) takes it
 * back here.
 */
class EarlyStart {
 private result:VoiceLiveEarly|null|undefined;private abandoned=false;
 readonly promise:Promise<VoiceLiveEarly|null>;
 constructor(input:{text:string}|{audio:{data:string;mimeType:string}},hooks:EngineHooks){
  this.promise=api('/api/native-agent/voice/live/early',{action:'start',sessionId:hooks.sessionId(),idempotencyKey:crypto.randomUUID(),...input})
   .then(value=>{const parsed=VoiceLiveEarly.safeParse(value);return parsed.success?parsed.data:null;},()=>null)
   .then(result=>{
    this.result=result;
    if(result?.state==='started'){if(result.created)hooks.session(result.sessionId);if(this.abandoned)void this.cancel(result);}
    return result;
   });
 }
 private cancel(result:Extract<VoiceLiveEarly,{state:'started'}>){return api('/api/native-agent/voice/live/early',{action:'cancel',sessionId:result.sessionId,runId:result.runId}).catch(()=>undefined);}
 /** For the final turn: the started run, waiting a little for the start to answer; a start that answers later is taken back. */
 async take(waitMs=4000):Promise<{runId:string;text:string}|undefined>{
  const result=this.result!==undefined?this.result:await Promise.race([this.promise,new Promise<undefined>(resolve=>setTimeout(()=>resolve(undefined),waitMs))]);
  if(result===undefined){this.abandoned=true;return undefined;}
  return result?.state==='started'?{runId:result.runId,text:result.text}:undefined;
 }
 /** No final turn for this utterance: take the run back (now, or when the start answers). */
 drop(){
  this.abandoned=true;
  if(this.result?.state==='started')void this.cancel(this.result);
 }
}

export class PipelineEngine implements LiveEngine {
 private mic:MicInput|null=null;
 private early:EarlyStart|null=null;
 private speechAt=0;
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
    interim:text=>{
     if(!this.capturing){this.capturing=true;this.refresh();}
     if(this.earlyOn&&!this.early&&earlyLength(text)>=this.options.settings.earlyStartChars)this.early=new EarlyStart({text},hooks);
    },
    final:text=>{this.capturing=false;const early=this.early;this.early=null;this.interrupt();hooks.caption('user',text,'final');void this.send({text},early);},
    error:value=>{this.capturing=false;this.dropEarly();hooks.error(value);this.refresh();},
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
 private get earlyOn(){return this.options.settings.earlyStart===true;}
 /** With server speech recognition: the words so far once, after earlyStartMs of speech (one extra transcription per long utterance). */
 private maybeEarly(){
  if(!this.earlyOn||this.early||this.browserStt||performance.now()-this.speechAt<this.options.settings.earlyStartMs)return;
  const samples=concatFloat(this.chunks);
  this.early=new EarlyStart({audio:{data:toBase64(encodeWav(floatTo16(downsample(samples,this.rate,16000)),16000)),mimeType:'audio/wav'}},this.options.hooks);
 }
 private dropEarly(){this.early?.drop();this.early=null;}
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
   if(this.talking){this.chunks.push(frame);this.maybeEarly();}else this.ring.push(frame);
   return;
  }
  const config=vadConfig(this.options.settings.vadSensitivity,this.options.speaker.speaking);
  const step=vadStep(this.vad,rms(frame),performance.now(),config);
  this.vad=step.state;
  if(step.event==='start'){
   // Barge-in: speaking over the assistant stops it and this becomes the next request.
   this.interrupt();
   this.capturing=true;this.chunks=[this.ring.take(),frame];this.speechAt=performance.now();this.dropEarly();this.refresh();return;
  }
  if(this.capturing){this.chunks.push(frame);if(step.event!=='end')this.maybeEarly();}else this.ring.push(frame);
  if(step.event==='end')this.finish();
 }
 private interrupt(){
  if(this.options.speaker.speaking||this.turn){this.turn?.abort();this.turn=null;this.working=null;this.options.speaker.stop();this.options.hooks.agent(null);}
 }
 private finish(){
  if(this.browserStt){this.listener?.stop();this.capturing=false;this.refresh();return;}
  const samples=concatFloat(this.chunks),early=this.early;
  this.chunks=[];this.capturing=false;this.early=null;
  if(samples.length<this.rate*0.3){early?.drop();this.refresh();return;}
  const wav=encodeWav(floatTo16(downsample(samples,this.rate,16000)),16000);
  void this.send({audio:{data:toBase64(wav),mimeType:'audio/wav'}},early);
 }
 private async send(input:{audio:{data:string;mimeType:string}}|{text:string},early:EarlyStart|null=null){
  const controller=new AbortController();this.turn=controller;this.working=null;this.refresh();
  const hooks=this.options.hooks;
  try{
   const started=await early?.take();
   if(controller.signal.aborted){early?.drop();return;}
   await runAgentTurn({sessionId:hooks.sessionId(),...input,speak:!this.browserTts,source:'pipeline',idempotencyKey:crypto.randomUUID(),...started?{early:started}:{}},event=>{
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
  if(muted&&this.capturing){this.chunks=[];this.capturing=false;this.vad=vadInit();this.dropEarly();this.refresh();}
 }
 setTalking(down:boolean){
  if(!this.options.settings.pushToTalk||down===this.talking)return;
  this.talking=down;
  if(this.browserStt){
   if(down){this.interrupt();this.dropEarly();this.capturing=true;this.listener?.start();this.refresh();}
   else this.finish();
   return;
  }
  if(down){this.interrupt();this.capturing=true;this.chunks=this.ring?[this.ring.take()]:[];this.speechAt=performance.now();this.dropEarly();this.refresh();}
  else this.finish();
 }
 level(){return this.mic?.level()??0;}
 stop(){
  this.stopped=true;this.turn?.abort();this.turn=null;this.listener?.abort();this.listener=null;this.dropEarly();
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
 protected usage=new UsageReporter(undefined);
 protected readonly transcript:TranscriptRecorder;
 private readonly ticker:ReturnType<typeof setInterval>;
 constructor(protected readonly options:EngineOptions,engine:'realtime-openai'|'realtime-gemini'){
  this.bridge=agentBridge(options.hooks,text=>this.inject(text),this.controller.signal);
  this.transcript=new TranscriptRecorder(engine,options.hooks,options.settings.recordTranscripts!==false);
  this.ticker=setInterval(()=>this.transcript.tick(),5000);
  options.speaker.onSpeaking=on=>{if(!this.stopped)options.hooks.state(on?'speaking':this.bridge.busy?'working':'listening');};
 }
 abstract start():Promise<void>;
 protected abstract inject(text:string):void;
 protected abstract answer(callId:string,name:string,output:unknown):void;
 protected async token(engine:'realtime-openai'|'realtime-gemini'){
  const token=VoiceLiveToken.parse(await api('/api/native-agent/voice/live/token',{engine}));
  this.usage=new UsageReporter(token.usageId);
  return token;
 }
 /** The microphone track is on only while not muted and, in push-to-talk, while the key is held. */
 protected applyMic(){this.mic?.setMuted(this.muted||this.options.settings.pushToTalk&&!this.talking);}
 protected act(action:RealtimeAction){
  const hooks=this.options.hooks;
  switch(action.kind){
   case 'ready':hooks.state('listening');this.usage.start();break;
   case 'user_transcript':
    hooks.caption('user',action.text,action.final?'final':'delta');
    if(action.final){this.bridge.note('user',action.text);this.transcript.add([{who:'user',text:action.text}]);this.said.user='';}else this.said.user+=action.text;
    break;
   case 'assistant_transcript':
    hooks.caption('ai',action.text,action.final?'final':'delta');
    if(action.final){this.bridge.note('assistant',action.text);this.transcript.add([{who:'ai',text:action.text}]);this.said.ai='';}else this.said.ai+=action.text;
    break;
   case 'user_speaking':this.options.speaker.stop();hooks.state('hearing');break;
   case 'assistant_speaking':hooks.state(action.on?'speaking':this.bridge.busy?'working':'listening');break;
   case 'interrupted':this.options.speaker.stop();hooks.state('hearing');break;
   case 'turn_complete':
    // Engines that only stream deltas (Gemini) close their captions here.
    if(this.said.user.trim()){this.bridge.note('user',this.said.user);this.transcript.add([{who:'user',text:this.said.user.trim()}]);hooks.caption('user','','final');}
    if(this.said.ai.trim()){this.bridge.note('assistant',this.said.ai);this.transcript.add([{who:'ai',text:this.said.ai.trim()}]);hooks.caption('ai','','final');}
    this.said={user:'',ai:''};
    break;
   case 'audio':this.options.speaker.playPcm(pcm16Base64ToFloat(action.data),action.rate);break;
   case 'function_call':{
    if(this.answered.has(action.callId))break;
    this.answered.add(action.callId);
    hooks.state('working');
    // The talk so far is recorded before the request, so the chat keeps the order.
    void this.transcript.flush().then(()=>this.bridge.call(action.name,action.args)).then(output=>{if(!this.stopped)this.answer(action.callId,action.name,output);});
    break;
   }
   case 'error':hooks.error(action.message);break;
  }
 }
 setMuted(muted:boolean){this.muted=muted;this.applyMic();}
 setTalking(down:boolean){if(!this.options.settings.pushToTalk||down===this.talking)return;this.talking=down;this.applyMic();this.talked(down);}
 protected talked(_down:boolean){}
 level(){return this.mic?.level()??0;}
 stop(){
  this.stopped=true;this.controller.abort();this.mic?.close();this.mic=null;this.options.speaker.onSpeaking=null;this.options.speaker.stop();
  clearInterval(this.ticker);this.usage.end();
  if(this.said.user.trim())this.transcript.add([{who:'user',text:this.said.user.trim()}]);
  if(this.said.ai.trim())this.transcript.add([{who:'ai',text:this.said.ai.trim()}]);
  this.said={user:'',ai:''};void this.transcript.flush(true);
 }
}

export class OpenAiRealtimeEngine extends RealtimeBase {
 constructor(options:EngineOptions){super(options,'realtime-openai');}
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
 constructor(options:EngineOptions){super(options,'realtime-gemini');}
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

/** Resolves when the offer has all its ICE candidates (the GPT-Live server exchange is one request, no trickle). */
async function iceGathered(peer:RTCPeerConnection,timeoutMs=10_000){
 if(peer.iceGatheringState==='complete')return;
 await new Promise<void>((resolve,reject)=>{
  const timer=setTimeout(()=>{peer.removeEventListener('icegatheringstatechange',check);reject(new Error('네트워크 후보(ICE)를 모으지 못했습니다.'));},timeoutMs);
  function check(){if(peer.iceGatheringState!=='complete')return;clearTimeout(timer);peer.removeEventListener('icegatheringstatechange',check);resolve();}
  peer.addEventListener('icegatheringstatechange',check);check();
 });
}

/**
 * GPT-Live over WebRTC (https://developers.openai.com/api/docs/guides/voice-webrtc?api=live): microphone and voice on media tracks,
 * JSON events on the 'oai-events' data channel. Full duplex: the model listens while it speaks and stops when interrupted, so there is
 * no barge-in logic here. Ending sends session.close and waits (up to 5 s) for session.closed and its final usage.
 */
export class GptLiveEngine implements LiveEngine {
 private mic:MicInput|null=null;private peer:RTCPeerConnection|null=null;private channel:RTCDataChannel|null=null;
 private stopped=false;private muted=false;private talking=false;private closing=false;
 private readonly lines=new TranscriptLines();private history:TranscriptLine[]=[];private sinceDelegation:TranscriptLine[]=[];
 private readonly transcript:TranscriptRecorder;private usage=new UsageReporter(undefined);
 private readonly controller=new AbortController();private timer:ReturnType<typeof setInterval>|null=null;
 private readonly running=new Map<string,{doing:string;quietAt:number}>();private state:LiveState|null=null;
 constructor(private readonly options:EngineOptions){this.transcript=new TranscriptRecorder('gpt-live',options.hooks,options.settings.recordTranscripts!==false);}
 async start(){
  const hooks=this.options.hooks;
  this.show('connecting');
  this.mic=await MicInput.open(this.options.deviceId,false);
  if(this.stopped){this.mic.close();return;}
  this.applyMic();
  const peer=new RTCPeerConnection();this.peer=peer;
  peer.ontrack=event=>this.options.speaker.attachStream(event.streams[0]??new MediaStream([event.track]));
  for(const track of this.mic.stream.getAudioTracks())peer.addTrack(track,this.mic.stream);
  // The data channel and its listener exist before the offer (the guide's order).
  const channel=peer.createDataChannel('oai-events');this.channel=channel;
  channel.onmessage=event=>{try{for(const action of gptLiveActions(JSON.parse(String(event.data)) as Record<string,unknown>))this.act(action);}catch{/* not JSON */}};
  channel.onclose=()=>{if(!this.stopped&&!this.closing)hooks.error('GPT-Live 연결이 끊겼습니다.');};
  peer.onconnectionstatechange=()=>{if(!this.stopped&&!this.closing&&peer.connectionState==='failed')hooks.error('GPT-Live 연결이 끊겼습니다.');};
  await peer.setLocalDescription(await peer.createOffer());
  await iceGathered(peer);
  const sdp=peer.localDescription?.sdp;
  if(!sdp)throw new Error('연결 제안(SDP)을 만들지 못했습니다.');
  // The server creates the session with its API key and returns only the answer: no credential reaches this page.
  const result=VoiceLiveConnect.parse(await api('/api/native-agent/voice/live/connect',{engine:'gpt-live',sdp}));
  this.usage=new UsageReporter(result.usageId);
  if(this.stopped){this.usage.end();return;}
  await peer.setRemoteDescription({type:'answer',sdp:result.sdp});
  this.timer=setInterval(()=>this.tick(),500);
 }
 private show(state:LiveState){if(state!==this.state){this.state=state;this.options.hooks.state(state);}}
 private send(event:unknown){if(this.channel?.readyState==='open')this.channel.send(JSON.stringify(event));}
 private act(action:GptLiveAction){
  const hooks=this.options.hooks,now=Date.now();
  switch(action.kind){
   case 'ready':this.usage.start();this.show('listening');break;
   case 'user_transcript':this.lines.push('user',action.text,now);hooks.caption('user',action.text,'delta');break;
   case 'assistant_transcript':this.lines.push('ai',action.text,now);hooks.caption('ai',action.text,'delta');break;
   case 'delegation':void this.delegate(action.id);break;
   case 'usage':this.usage.provider(action.seconds);break;
   case 'closed':this.usage.end(action.seconds);if(!this.stopped&&!this.closing)hooks.error('GPT-Live 세션이 끝났습니다 ('+action.reason+').');this.teardown();break;
   case 'error':hooks.error(action.message);break;
  }
 }
 /** Lines that ended (a pause of the speaker) close their caption and go to the context and the chat record. */
 private settle(all=false){
  const closed=this.lines.close(Date.now(),all);
  for(const line of closed){this.options.hooks.caption(line.who,'','final');this.history.push(line);this.sinceDelegation.push(line);}
  if(this.history.length>60)this.history.splice(0,this.history.length-60);
  this.transcript.add(closed);
 }
 private tick(){
  if(this.stopped)return;
  this.settle();this.transcript.tick();
  const now=Date.now(),user=this.lines.lastAt('user'),ai=this.lines.lastAt('ai');
  this.show(user!==null&&now-user<1200?'hearing':ai!==null&&now-ai<1200?'speaking':this.running.size?'working':'listening');
 }
 /** Client delegation: the request is the owner's words since the last one; the AgentOS agent runs it and its result is said. */
 private async delegate(id:string){
  const hooks=this.options.hooks;
  this.settle(true);
  const {request,context}=delegationRequest(this.sinceDelegation,this.history);
  this.sinceDelegation=[];
  if(!request){this.send(gptLiveAppend(id,'The request was not heard clearly. Ask the owner to say it again.'));return;}
  const job={doing:'',quietAt:Date.now()};this.running.set(id,job);
  hooks.agent('요청을 보냈습니다');this.show('working');
  // The talk before the request is recorded first, so the chat keeps the order.
  await this.transcript.flush();
  let result:AgentTurnResult;
  try{
   result=await runAgentTurn({sessionId:hooks.sessionId(),text:request,speak:false,source:'ask_agent',idempotencyKey:crypto.randomUUID(),...context?{context}:{}},event=>{
    if(event.type==='session'&&event.created)hooks.session(event.sessionId);
    if(event.type==='status'){
     job.doing=event.text;hooks.agent(event.text);
     // Quiet progress the model can use when asked, at most every 15 s.
     if(Date.now()-job.quietAt>=15_000){job.quietAt=Date.now();this.send(gptLiveAppend(id,'AgentOS agent progress: '+event.text.slice(0,300),true));}
    }
   },this.controller.signal);
  }catch(reason){
   if(this.stopped)return;
   result={state:'failed',text:reason instanceof Error?reason.message:String(reason)};
  }finally{
   this.running.delete(id);
   if(!this.running.size)hooks.agent(null);
  }
  if(this.stopped)return;
  const head=result.state==='succeeded'?'AgentOS agent result for the request "'+request.slice(0,200)+'": ':'AgentOS agent '+result.state+' for "'+request.slice(0,200)+'": ';
  for(const chunk of commentaryChunks(head+(result.text||'(no text)')))this.send(gptLiveAppend(id,chunk));
 }
 private applyMic(){this.mic?.setMuted(this.muted||this.options.settings.pushToTalk&&!this.talking);}
 setMuted(muted:boolean){this.muted=muted;this.applyMic();}
 setTalking(down:boolean){if(!this.options.settings.pushToTalk||down===this.talking)return;this.talking=down;this.applyMic();}
 level(){return this.mic?.level()??0;}
 private teardown(){
  if(this.timer)clearInterval(this.timer);this.timer=null;
  try{this.channel?.close();}catch{/* closed */}
  this.peer?.close();this.peer=null;this.channel=null;
  this.mic?.close();this.mic=null;
  this.options.speaker.stop();
  this.usage.end();
 }
 stop(){
  if(this.stopped)return;
  this.stopped=true;this.controller.abort();
  this.settle(true);void this.transcript.flush(true);
  // Graceful close: the microphone stops now; the connection stays until session.closed (final usage) or 5 s.
  this.mic?.setMuted(true);
  if(this.channel?.readyState==='open'){this.closing=true;this.send(gptLiveClose());setTimeout(()=>this.teardown(),5000);}
  else this.teardown();
 }
}

export function createEngine(engine:VoiceLiveEngine,options:EngineOptions):LiveEngine{
 return engine==='realtime-openai'?new OpenAiRealtimeEngine(options):engine==='realtime-gemini'?new GeminiLiveEngine(options):engine==='gpt-live'?new GptLiveEngine(options):new PipelineEngine(options);
}
