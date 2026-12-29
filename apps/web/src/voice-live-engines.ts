import {VoiceMainUpdates,voiceUtterance} from '@agent-os/contracts/voice-live';
import {VoiceLiveConnect,VoiceLiveEarly,voiceLiveLimits,VoiceLiveToken,VoiceLiveTranscribe,VoiceLiveTurnEvent,type VoiceCallTurn,type VoiceLiveEngine,type VoiceLiveSettings} from '@agent-os/contracts/voice-live';
import {api,ApiError} from './api.ts';
import {BrowserListener,MicInput,Speaker} from './voice-live-audio.ts';
import {commentaryChunks,concatFloat,downsample,earlyLength,encodeWav,floatTo16,fromBase64,geminiActions,geminiAudio,geminiInject,geminiToolResponse,gptLiveActions,gptLiveAppend,gptLiveClose,LineReader,openAiActions,openAiFunctionOutput,openAiInject,pcm16Base64ToFloat,rms,SampleRing,SpokenOrder,toBase64,TranscriptLines,TurnLog,vadConfig,vadInit,vadStep,type AgentTurnResult,type GptLiveAction,type RealtimeAction,type TurnMark,type VadState} from './voice-live-model.ts';

// Realtime providers render the conversation; the main agent is submitted exactly once from the transcript.
// The pipeline runs through the same main endpoint and renders the streamed reply, without a realtime provider session.

export type LiveState='connecting'|'listening'|'hearing'|'thinking'|'working'|'speaking';
export interface EngineHooks {
 state(state:LiveState):void;
 /** `delta` adds to the open caption of `who`; `final` sets it and closes it. */
 caption(who:'user'|'ai',text:string,how:'delta'|'final'):void;
 /** What the AgentOS agent is doing now (null when it is not working). */
 agent(status:string|null):void;
 error(message:string):void;
 notice?(text:string):void;
 /** What is known about turn `n` of the call now (TurnLog); told again when more is known. */
 turn?(n:number,turn:VoiceCallTurn):void;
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
 callId?:string;
 plan?:{stt:'server'|'browser'|null;tts:'server'|'browser'|null};language?:string;
}

let csrf:string|null|undefined;
async function csrfToken(){
 if(csrf===undefined)csrf=(await api<{csrfToken:string|null}>('/api/owner/session')).csrfToken;
 return csrf;
}
export interface TurnBody {sessionId:string|null;callId?:string;acceptedOnly?:boolean;text?:string;audio?:{data:string;mimeType:string};speak:boolean;idempotencyKey:string;source:'pipeline'|'ask_agent';context?:string;early?:{runId:string;text:string}}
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
  if(body.acceptedOnly&&event.type==='run')result={state:'accepted',text:''};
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
/** fetch and its stream fail with a TypeError when the connection does: nobody knows whether the server took the request. */
const connectionLost=(reason:unknown)=>reason instanceof TypeError;
type SpokenInput={audio:{data:string;mimeType:string}}|{text:string};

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

type PipelineTurn={controller:AbortController;cut:boolean;runId:string|null;played:boolean};
const rateOf=(value:number|null|undefined)=>value&&value>=4000&&value<=384_000?Math.round(value):null;
/** The clock rate WebRTC agreed on for the provider's voice. */
const peerRate=(peer:RTCPeerConnection|null)=>{try{return rateOf(peer?.getReceivers().find(item=>item.track.kind==='audio')?.getParameters().codecs[0]?.clockRate);}catch{return null;}};
export class PipelineEngine implements LiveEngine {
 private mic:MicInput|null=null;
 private early:EarlyStart|null=null;
 private speechAt=0;
 private vad:VadState=vadInit();
 private ring:SampleRing|null=null;
 private chunks:Float32Array[]=[];
 private capturing=false;private talking=false;private stopped=false;
 private turn:PipelineTurn|null=null;private readonly order=new SpokenOrder(voiceLiveLimits.transcribeAtOnce);
 private working:string|null=null;
 private rate=48000;
 private readonly log:TurnLog;private readonly journal:MainCallJournal;
 private readonly streamed=new Set<string>();private readonly pending:{text:string;id:string}[]=[];
 private reading=false;private replyTimer:ReturnType<typeof setTimeout>|undefined;
 constructor(private readonly options:EngineOptions){
  this.log=new TurnLog('pipeline',options.hooks.turn);
  this.journal=new MainCallJournal(options.hooks,(kind,text,id)=>{if(kind==='answer'&&!this.streamed.has(id)){this.pending.push({text,id});this.readLater();}});
 }
 private readLater(){
  if(this.stopped||this.reading||!this.pending.length)return;
  clearTimeout(this.replyTimer);
  this.replyTimer=setTimeout(()=>void this.readReply(),380);
 }
 private async readReply(){
  if(this.stopped||this.reading||this.turn||this.capturing||this.options.speaker.speaking)return;
  while(this.pending[0]&&this.streamed.has(this.pending[0].id))this.pending.shift();
  const item=this.pending[0];if(!item)return;
  this.reading=true;
  try{
   if(this.browserTts)await this.options.speaker.speakBrowser(item.text.replace(/```[\s\S]*?(?:```|$)/g,''),this.lang);
   else if(this.options.callId){
    const clip=await api<{data:string;mimeType:string;made?:{model:string;voice:string;sampleRate:number|null}}>('/api/native-agent/voice/live/reply',{callId:this.options.callId,runId:item.id});
    if(this.stopped)return;
    if(this.capturing||this.turn)return; // Listen first; keep this result queued until the next pause.
    if(clip.made)Object.assign(this.log.facts,clip.made);
    if(clip.data)await this.options.speaker.enqueue(new Blob([fromBase64(clip.data) as Uint8Array<ArrayBuffer>],{type:clip.mimeType}));
   }
   this.pending.shift();
  }catch{this.pending.shift();if(!this.stopped)this.options.hooks.error('답을 소리로 읽지 못했어요. 메인에서 확인하세요.');}
  finally{this.reading=false;this.readLater();}
 }
 private listener:BrowserListener|null=null;
 private get browserStt(){return this.options.plan?.stt==='browser';}
 private get browserTts(){return this.options.plan?.tts==='browser';}
 private get lang(){return this.options.language??'ko-KR';}
 async start(){
  this.options.hooks.state('connecting');
  // Browser recognition listens on the browser's own microphone; this stream only drives the level meter (no sample frames needed).
  this.mic=await MicInput.open(this.options.deviceId,!this.browserStt);
  if(this.stopped){this.mic.close();return;}
  this.log.facts.deviceRate=rateOf(this.mic.context?.sampleRate);
  this.options.speaker.onSpeaking=on=>{this.refresh();if(!on)this.readLater();};
  if(this.browserStt){
   const hooks=this.options.hooks;
   this.listener=new BrowserListener(this.lang,{
    interim:text=>{
     if(this.stopped||this.muted)return;
     if(!this.capturing){this.capturing=true;this.log.started();this.refresh();}
     if(this.earlyOn&&!this.early&&earlyLength(text)>=this.options.settings.earlyStartChars)this.early=new EarlyStart({text},hooks);
    },
    final:text=>{if(this.stopped||this.muted)return;this.capturing=false;const early=this.early;this.early=null;this.interrupt();hooks.caption('user',text,'final');void this.send({text},early);},
    error:value=>{this.capturing=false;this.dropEarly();hooks.error(value);this.refresh();},
   });
   if(!this.options.settings.pushToTalk)this.listener.start();
  }else this.mic.onFrame((frame,rate)=>this.frame(frame,rate));
  this.refresh();
  // The main session is already known; a slow journal poll must not delay listening.
  void this.journal.start();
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
   this.interrupt();this.log.started();
   this.capturing=true;this.chunks=[this.ring.take(),frame];this.speechAt=performance.now();this.dropEarly();this.refresh();return;
  }
  if(this.capturing){this.chunks.push(frame);if(step.event!=='end')this.maybeEarly();}else this.ring.push(frame);
  if(step.event==='end')this.finish(step.state.voiceAt);
 }
 private interrupt(){
  if(this.options.speaker.speaking||this.turn){
   const turn=this.turn;this.turn=null;
   if(turn){turn.cut=true;if(turn.runId){if(!turn.played)this.streamed.delete(turn.runId);turn.controller.abort();}}
   this.working=null;this.options.speaker.stop();this.options.hooks.agent(null);
  }
 }
 private finish(endedAt?:number){
  if(this.browserStt){this.listener?.stop();this.capturing=false;this.refresh();return;}
  const samples=concatFloat(this.chunks),early=this.early;
  this.chunks=[];this.capturing=false;this.early=null;
  if(samples.length<this.rate*0.3){early?.drop();this.refresh();return;}
  if(endedAt!==undefined)this.log.ended(endedAt);
  const wav=encodeWav(floatTo16(downsample(samples,this.rate,16000)),16000);
  void this.send({audio:{data:toBase64(wav),mimeType:'audio/wav'}},early);
 }
 /**
  * The words of an utterance said while an earlier one is still handed over, recognised meanwhile. When the server has no free place for
  * that (429) or is an older one without it (404), the sound goes with its own turn as usual. A failure is kept until the turn comes, so
  * nothing overtakes.
  */
 private ahead(input:{audio:{data:string;mimeType:string}},mark:TurnMark):Promise<{input:SpokenInput}|{reason:unknown}>{
  return this.order.recognise(()=>api('/api/native-agent/voice/live/transcribe',input)).then(value=>{
   const {text}=VoiceLiveTranscribe.parse(value);
   if(!this.stopped)this.log.recognized(mark,performance.now());
   return {input:{text}};
  }).catch((reason:unknown)=>reason instanceof ApiError&&[404,429].includes(reason.status)?{input}:{reason});
 }
 private async send(input:SpokenInput,early:EarlyStart|null=null){
  const controller=new AbortController(),turn:PipelineTurn={controller,cut:false,runId:null,played:false};
  this.turn=turn;this.working=null;this.refresh();
  const hooks=this.options.hooks,sessionId=hooks.sessionId(),readyAt=performance.now(),mark=this.log.take(readyAt,false);
  if('text' in input)this.log.recognized(mark,readyAt);
  const onSound=()=>{
   if(turn.cut||this.stopped)return;
   if(this.browserTts)Object.assign(this.log.facts,{model:'브라우저',voice:this.options.speaker.browserVoiceName,sampleRate:null});
   this.log.sound(performance.now(),mark);
  };
  // One key for the utterance, whatever is sent again: the server starts at most one run for it.
  const place=this.order.enter(),idempotencyKey=crypto.randomUUID(),words='audio' in input&&place.ahead?this.ahead(input,mark):{input};
  try{
   // Keep a finished utterance in order through transcription and acceptance. Barge-in only cancels its playback.
   await place.before;
   if(!this.stopped)this.log.queued(mark,performance.now()-readyAt);
   const heard=await words;
   if('reason' in heard){early?.drop();throw heard.reason;}
   const said=heard.input;
   if('audio' in input&&'text' in said&&!turn.cut)hooks.caption('user',said.text,'final');
   const started=await early?.take();
   const submit=()=>runAgentTurn({sessionId,...said,...this.options.callId?{callId:this.options.callId}:{},speak:!turn.cut&&!this.browserTts,...turn.cut?{acceptedOnly:true}:{},source:'pipeline',idempotencyKey,...started?{early:started}:{}},event=>{
    if(event.type==='transcript'&&!this.stopped)this.log.recognized(mark,performance.now());
    if(event.type==='run'){
     turn.runId=event.runId;place.leave();
     if(!this.stopped)this.log.handed(mark,performance.now());
     if(turn.cut)controller.abort();else this.streamed.add(event.runId);
    }
    if(turn.cut||controller.signal.aborted)return;
    switch(event.type){
     case 'transcript':hooks.caption('user',event.text,'final');break;
     case 'session':if(event.created)hooks.session(event.sessionId);break;
     case 'speech_error':hooks.error('이 통화의 목소리로 읽지 못했어요. 답은 메인에 남아 있어요.');break;
     case 'status':this.working=event.text;hooks.agent(event.text);break;
     case 'sentence':hooks.caption('ai',event.text+' ','delta');if(this.browserTts){turn.played=true;void this.options.speaker.speakBrowser(event.text,this.lang,onSound);}break;
     case 'voice':Object.assign(this.log.facts,{model:event.model,voice:event.voice,sampleRate:event.sampleRate});break;
     case 'audio':turn.played=true;void this.options.speaker.enqueue(new Blob([fromBase64(event.data) as Uint8Array<ArrayBuffer>],{type:event.mimeType}),onSound);break;
     case 'final':hooks.caption('ai','','final');hooks.agent(null);break;
     default:break;
    }
    this.refresh();
   },controller.signal);
   try{await submit();}
   catch(reason){
    // Never for sound (it would be recognised, and paid, again) or an early start (it was already continued or taken back).
    if(!connectionLost(reason)||turn.runId||controller.signal.aborted||started||'audio' in said)throw reason;
    turn.cut=true; // Only its acceptance is asked again; the answer comes through the journal.
    await new Promise(resolve=>setTimeout(resolve,700));
    await submit();
   }
  }catch(reason){
   if(!this.stopped&&!isAbort(reason)&&!controller.signal.aborted&&!(reason instanceof ApiError&&reason.code==='voice_empty'))hooks.error(message(reason));
  }finally{
   place.leave();
   if(this.turn===turn){this.turn=null;this.working=null;hooks.agent(null);}
   this.refresh();this.readLater();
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
  else if(this.capturing)this.finish(performance.now());
 }
 level(){return this.mic?.level()??0;}
 stop(){
  this.stopped=true;this.journal.stop();clearTimeout(this.replyTimer);this.interrupt();this.listener?.abort();this.listener=null;this.dropEarly();
  this.mic?.close();this.mic=null;
  this.options.speaker.onSpeaking=null;this.options.speaker.stop();
 }
}

/** Share the canonical conversation journal, not the provider's independent conversation. */
class MainCallJournal {
 private cursor=-1;private timer:ReturnType<typeof setTimeout>|undefined;private closed=false;
 private queued=Promise.resolve();private seen=new Set<string>();
 constructor(private readonly hooks:EngineHooks,private readonly deliver:(kind:'typed'|'answer',text:string,key:string)=>void){}
 async start(){if(this.closed)return;window.addEventListener('agentos:main-typed',this.typed);await this.poll();}
 private typed=(event:Event)=>{
  const {id,text,key}=(event as CustomEvent<{id:string;text:string;key:string}>).detail;
  if(id===this.hooks.sessionId())this.receive('typed',text,key);
 };
 private receive(kind:'typed'|'answer',text:string,key:string){
  const id=kind+':'+key;
  if(this.seen.has(id))return;
  this.seen.add(id);if(this.seen.size>1000)this.seen.delete(this.seen.values().next().value!);
  this.deliver(kind,text,key);
 }
 private async poll(){
  try{
   const update=VoiceMainUpdates.parse(await api('/api/native-agent/voice/live/updates?after='+this.cursor));
   if(this.closed)return;
   this.cursor=update.after;
   for(const item of update.items)this.receive(item.kind,item.text,item.kind==='answer'?item.id:item.key);
  }catch{/* reconnecting the journal never starts a second run */}
  finally{if(!this.closed)this.timer=setTimeout(()=>void this.poll(),700);}
 }
 submit(text:string,key:string,accepted:()=>void){
  this.queued=this.queued.then(async()=>{
   await runAgentTurn({sessionId:this.hooks.sessionId(),text,speak:false,source:'ask_agent',idempotencyKey:key,acceptedOnly:true},event=>{
    if(event.type==='run'){accepted();if(!this.closed)this.hooks.agent('메인에 보냈어요.');}
   });
  }).catch(reason=>{if(!this.closed)this.hooks.error(message(reason));});
 }
 exchange(text:string,answer:string,key:string){
  this.queued=this.queued.then(async()=>{await postOwner('/api/native-agent/voice/live/exchange',{text,answer,idempotencyKey:key},true);}).catch(reason=>{if(!this.closed)this.hooks.error(message(reason));});
 }
 stop(){this.closed=true;clearTimeout(this.timer);window.removeEventListener('agentos:main-typed',this.typed);}
}

abstract class RealtimeBase implements LiveEngine {
 protected mic:MicInput|null=null;protected stopped=false;protected muted=false;protected talking=false;
 protected readonly controller=new AbortController();protected usage=new UsageReporter(undefined);
 protected readonly journal:MainCallJournal;
 protected readonly log:TurnLog;protected remoteSpeaking=false;protected hearing=false;protected generating=false;protected connected=false;
 private said={user:'',ai:''};private local:{text:string;key:string}|null=null;
 private readonly results:string[]=[];private readonly typedUpdates:string[]=[];
 private pulse:ReturnType<typeof setTimeout>|undefined;private responseTimer:ReturnType<typeof setTimeout>|undefined;
 private answered=new Set<string>();private lastInputId='';private suppress=false;private outputEnded=false;
 private settling:ReturnType<typeof setTimeout>|undefined;private replied=false;
 /** What was transcribed before the speaker started again: whole words of an earlier sentence. */
 private before='';
 /** `marksEnd`: the provider says when the transcript of an utterance is complete (OpenAI). Gemini may not: see settle(). */
 constructor(protected readonly options:EngineOptions,private readonly marksEnd=true){
  this.log=new TurnLog(marksEnd?'realtime-openai':'realtime-gemini',options.hooks.turn);
  this.journal=new MainCallJournal(options.hooks,(kind,text)=>{
   if(kind==='typed'){this.typedUpdates.push(text);this.drainTyped();}
   else{this.results.push(text);this.schedule();}
  });
  options.speaker.onSpeaking=on=>{if(this.stopped)return;if(on)this.firstAudio();options.hooks.state(on?'speaking':this.hearing?'hearing':'listening');if(!on)this.schedule();};
 }
 abstract start():Promise<void>;
 protected abstract inject(text:string,silent?:boolean):void;
 protected abstract answer(callId:string,name:string,output:unknown):void;
 protected async token(engine:'realtime-openai'|'realtime-gemini',reconnect?:{callId?:string;resume?:string}){
  const token=VoiceLiveToken.parse(await api('/api/native-agent/voice/live/token',{engine,...reconnect}));
  this.usage.end();this.usage=new UsageReporter(token.usageId);Object.assign(this.log.facts,{model:token.model,voice:token.voice});return token;
 }
 protected applyMic(){this.mic?.setMuted(this.muted||this.options.settings.pushToTalk&&!this.talking);}
 protected firstAudio(){this.log.sound(performance.now());}
 protected userEnd(at:number|null=performance.now()){
  if(at!==null)this.log.ended(at);
  this.hearing=false;this.schedule();this.settle();
 }
 /**
  * Gemini's `inputTranscription.finished` is in its SDK types but not in the API reference, and is reported never to arrive
  * (googleapis/js-genai#1429; google/adk-python works around it). So an utterance is also complete when the speaker is silent and no
  * more words came for a while: half a second once the model has begun to answer (its own turn detection ended the turn), else longer.
  * Words that come later still are the next message: none are lost, and none are sent twice.
  */
 protected settle(){
  clearTimeout(this.settling);
  if(this.marksEnd||this.hearing||!this.said.user.trim())return;
  this.settling=setTimeout(()=>{if(!this.hearing)this.finishUser();},this.replied?500:1500);
 }
 private modelReplies(){if(!this.replied&&this.said.user.trim()){this.replied=true;this.settle();}}
 /** Whether the microphone hears speech now (an engine without its own detector: the provider's word is taken). */
 protected micSpeaking(){return true;}
 protected userStart(){
  if(this.hearing)return;
  // Answered already: what is still open belongs to the turn before. Not answered: the speaker only paused, the words go on.
  clearTimeout(this.settling);if(!this.marksEnd&&this.replied)this.finishUser();
  this.flushLocal();this.said.ai='';this.outputEnded=false;this.before=this.said.user;this.hearing=true;this.log.started();this.options.speaker.stop();this.options.hooks.state('hearing');
 }
 private drainTyped(){if(this.connected)while(this.typedUpdates.length)this.inject(this.typedUpdates.shift()!,true);}
 protected schedule(){
  clearTimeout(this.pulse);
  if(this.stopped||!this.connected||!this.results.length)return;
  this.pulse=setTimeout(()=>{
   if(this.hearing||this.generating||this.remoteSpeaking||this.options.speaker.speaking){this.schedule();return;}
   this.options.hooks.agent(null);this.suppress=false;this.generating=true;this.said.ai='';this.outputEnded=false;
   this.inject('Read this verified main-agent answer briefly, without adding claims: '+JSON.stringify(this.results.shift()!));
   clearTimeout(this.responseTimer);this.responseTimer=setTimeout(()=>{this.generating=false;this.schedule();},15_000);
  },360);
 }
 private finishUser(){
  const text=this.said.user.trim();this.said.user='';this.before='';this.replied=false;clearTimeout(this.settling);
  if(!text)return;
  this.flushLocal();this.options.hooks.caption('user',text,'final');
  const at=performance.now(),kind=voiceUtterance(text),key=crypto.randomUUID(),mark=this.log.take(at,false);this.log.recognized(mark,at);this.suppress=kind==='quiet';
  if(kind==='request')this.journal.submit(text,key,()=>this.log.handed(mark,performance.now()));
  else if(kind==='local'){this.local={text,key};if(this.outputEnded)this.flushLocal();}
  else this.journal.exchange(text,'',key);
 }
 private flushLocal(){
  if(!this.local)return;
  this.journal.exchange(this.local.text,this.said.ai.trim().slice(0,2000),this.local.key);this.local=null;this.said.ai='';
 }
 protected act(action:RealtimeAction){
  const hooks=this.options.hooks;
  switch(action.kind){
   case 'ready':this.connected=true;hooks.state('listening');this.usage.start();this.drainTyped();this.schedule();break;
   case 'user_transcript':
    if(action.final&&action.id&&action.id===this.lastInputId)break;
    if(action.final&&this.hearing)this.userEnd(null); // Final text is not a separate speech-stop event.
    this.said.user=action.final&&!action.append?action.text:this.said.user+action.text;
    if(action.final){if(action.id)this.lastInputId=action.id;this.finishUser();}
    else{hooks.caption('user',action.text,'delta');this.settle();}
    break;
   case 'assistant_transcript':
    this.modelReplies();
    this.said.ai=action.final?action.text:this.said.ai+action.text;
    hooks.caption('ai',action.text,action.final?'final':'delta');break;
   case 'user_speaking':this.userStart();this.suppress=false;break;
   case 'user_end':this.userEnd();break;
   case 'assistant_speaking':this.remoteSpeaking=action.on;if(action.on)this.firstAudio();else this.schedule();hooks.state(action.on?'speaking':'listening');break;
   case 'interrupted':this.options.speaker.stop();this.generating=false;if(!this.hearing){this.userStart();if(!this.micSpeaking())this.userEnd();}break;
   case 'turn_complete':
    // Gemini transcription is an independent stream: words may still come after turnComplete, so it only starts the short wait.
    this.modelReplies();
    if(this.said.ai.trim())hooks.caption('ai','','final');
    this.outputEnded=true;this.flushLocal();clearTimeout(this.responseTimer);this.generating=false;this.schedule();break;
   case 'audio':this.modelReplies();if(!this.hearing&&!this.suppress){this.generating=true;this.log.facts.sampleRate=rateOf(action.rate);this.options.speaker.playPcm(pcm16Base64ToFloat(action.data),action.rate);}break;
   case 'function_call':
    if(this.answered.has(action.callId))break;
    this.answered.add(action.callId);
    this.answer(action.callId,action.name,{state:'managed_by_app',message:'The app dispatches finished transcripts. Do not start or repeat a task.'});break;
   case 'error':hooks.error(action.message);break;
  }
 }
 setMuted(muted:boolean){this.muted=muted;this.applyMic();}
 setTalking(down:boolean){if(!this.options.settings.pushToTalk||down===this.talking)return;this.talking=down;this.applyMic();this.talked(down);}
 protected talked(_down:boolean){}
 level(){return this.mic?.level()??0;}
 stop(){
  if(this.stopped)return;
  // Words said just before hanging up still reach the main conversation; half a sentence does not.
  if(!this.marksEnd){if(this.hearing)this.said.user=this.before;this.finishUser();}
  clearTimeout(this.settling);this.flushLocal();this.stopped=true;this.journal.stop();this.controller.abort();this.mic?.close();this.mic=null;
  this.options.speaker.onSpeaking=null;this.options.speaker.stop();clearTimeout(this.pulse);clearTimeout(this.responseTimer);this.usage.end();
 }
}

export class OpenAiRealtimeEngine extends RealtimeBase {
 constructor(options:EngineOptions){super(options);}
 private peer:RTCPeerConnection|null=null;
 private channel:RTCDataChannel|null=null;
 async start(){
  const hooks=this.options.hooks;
  hooks.state('connecting');
  await this.journal.start();
  const token=await this.token('realtime-openai');
  if(this.stopped)return;
  if(token.engine!=='realtime-openai')throw new Error('잘못된 연결 정보');
  this.mic=await MicInput.open(this.options.deviceId,false);
  if(this.stopped){this.mic.close();return;}this.applyMic();this.log.facts.deviceRate=rateOf(this.mic.context?.sampleRate);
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
 protected firstAudio(){this.log.facts.sampleRate=peerRate(this.peer);super.firstAudio();}
 private send(events:readonly unknown[]){if(this.channel?.readyState==='open')for(const event of events)this.channel.send(JSON.stringify(event));}
 protected inject(text:string,silent=false){const events=openAiInject(silent?'Typed context only, do not reply: '+text:text);this.send(silent?events.slice(0,1):events);}
 protected answer(callId:string,_name:string,output:unknown){this.send(openAiFunctionOutput(callId,output).slice(0,1));}
 stop(){super.stop();try{this.channel?.close();}catch{/* closed */}this.peer?.close();this.peer=null;this.channel=null;}
}

export class GeminiLiveEngine extends RealtimeBase {
 constructor(options:EngineOptions){super(options,false);}
 protected micSpeaking(){return this.vad.phase!=='silence';}
 private socket:WebSocket|null=null;
 private id:string|undefined;private handle:string|undefined;private reconnecting=false;
 private vad=vadInit();private voiceIdentity:string|undefined;
 async start(){
  this.options.hooks.state('connecting');await this.journal.start();if(this.stopped)return;
  const connecting=this.open();
  try{await connecting;this.mic=await MicInput.open(this.options.deviceId,true);}catch(error){if(!this.stopped)throw error;return;}
  if(this.stopped){this.mic.close();return;}
  this.applyMic();this.log.facts.deviceRate=rateOf(this.mic.context?.sampleRate);
  this.mic.onFrame((frame,rate)=>{
   if(this.stopped||!this.connected)return;
   const prev=this.vad;
   const step=vadStep(prev,rms(frame),performance.now(),{...vadConfig(this.options.settings.vadSensitivity,this.options.speaker.speaking),silenceMs:380});
   this.vad=step.state;
   if(step.event==='start')this.act({kind:'user_speaking'});
   if(step.event==='end'&&this.hearing)this.userEnd(step.state.voiceAt);
   this.send(geminiAudio(toBase64(new Uint8Array(floatTo16(downsample(frame,rate,16000)).buffer))));
  });
 }
 private async open(){
  const token=await this.token('realtime-gemini',{...this.id?{callId:this.id}:{},...this.handle?{resume:this.handle}:{}});
  if(this.stopped)return;
  if(token.engine!=='realtime-gemini')throw new Error('잘못된 연결 정보');
  const identity=token.model+' / '+token.voice;
  if(this.voiceIdentity&&identity!==this.voiceIdentity)throw new Error('같은 목소리로 다시 연결할 수 없습니다.');
  this.id=token.callId;this.voiceIdentity=identity;if(token.voiceNotice)this.options.hooks.notice?.(token.voiceNotice);
  const socket=new WebSocket(token.wsUrl+'?access_token='+encodeURIComponent(token.token));this.socket=socket;
  socket.binaryType='arraybuffer';
  await new Promise<void>((resolve,reject)=>{
   let ready=false;const timer=setTimeout(()=>{reject(new Error('Gemini Live 연결 시간이 지났습니다.'));socket.close();},10_000);
   socket.onopen=()=>socket.send(JSON.stringify({setup:token.setup}));
   socket.onerror=()=>{if(!ready){clearTimeout(timer);reject(new Error('Gemini Live에 연결하지 못했습니다.'));}};
   socket.onclose=()=>{
    clearTimeout(timer);
    if(!ready)reject(new Error('Gemini Live 연결이 닫혔습니다.'));
    else if(this.socket===socket)void this.reconnect();
   };
   socket.onmessage=event=>{
    if(this.stopped||this.socket!==socket)return;
    let value:Record<string,unknown>;
    try{value=JSON.parse(typeof event.data==='string'?event.data:new TextDecoder().decode(event.data as ArrayBuffer));}catch{return;}
    for(const action of geminiActions(value)){
     if(action.kind==='ready'){ready=true;clearTimeout(timer);resolve();}
     this.act(action);
    }
    const update=value.sessionResumptionUpdate as {resumable?:boolean;newHandle?:string}|undefined;
    if(update?.resumable&&update.newHandle)this.handle=update.newHandle;
    if(value.goAway)void this.reconnect();
   };
  });
 }
 private async reconnect(){
  if(this.reconnecting||this.stopped)return;
  this.reconnecting=true;this.log.facts.reconnects++;this.connected=false;this.generating=false;this.hearing=false;this.vad=vadInit();this.settle();this.options.speaker.stop();
  const old=this.socket;this.socket=null;old?.close();this.usage.end();this.options.hooks.state('connecting');
  try{
   try{await this.open();}catch(error){if(!this.handle||this.stopped)throw error;this.handle=undefined;this.options.hooks.notice?.('같은 목소리로 연결하고 메인 대화를 다시 불러왔어요.');await this.open();}
  }catch(error){if(!this.stopped)this.options.hooks.error('다시 연결하지 못했어요. '+message(error));}
  finally{this.reconnecting=false;}
 }
 private send(value:unknown){if(this.socket?.readyState===WebSocket.OPEN)this.socket.send(JSON.stringify(value));}
 protected inject(text:string,silent=false){
  // Gemini 2.5 BidiGenerateContent: a clientContent update with turnComplete=false adds context without requesting a reply.
  this.send(silent?geminiInject('Typed context only: '+JSON.stringify(text),false):{realtimeInput:{text}});
 }
 protected answer(callId:string,name:string,output:unknown){this.send(geminiToolResponse(callId,name,output));}
 protected talked(down:boolean){if(!down){this.userEnd();this.send({realtimeInput:{audioStreamEnd:true}});}}
 stop(){super.stop();this.connected=false;try{this.socket?.close();}catch{/* closed */}this.socket=null;}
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
 private readonly lines=new TranscriptLines();private local:{text:string;key:string}|null=null;
 private readonly journal:MainCallJournal;private pending:string[]=[];private typed:string[]=[];private usage=new UsageReporter(undefined);
 private timer:ReturnType<typeof setInterval>|null=null;private readonly log:TurnLog;private state:LiveState|null=null;
 constructor(private readonly options:EngineOptions){this.log=new TurnLog('gpt-live',options.hooks.turn);this.journal=new MainCallJournal(options.hooks,(kind,text)=>{if(kind==='typed')this.typed.push(text);else this.pending.push(text);});}
 async start(){
  const hooks=this.options.hooks;
  this.show('connecting');await this.journal.start();if(this.stopped)return;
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
  Object.assign(this.log.facts,{model:result.model,voice:result.voice,deviceRate:rateOf(this.mic?.context?.sampleRate)});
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
   // GPT-Live has no speech-stop event here; use the last user caption chunk as the legacy end proxy.
   case 'user_transcript':this.log.ended(now);this.lines.push('user',action.text,now);hooks.caption('user',action.text,'delta');break;
   // The words come with the voice: the nearest sign of its first sound on this connection.
   case 'assistant_transcript':this.log.facts.sampleRate=peerRate(this.peer);this.log.sound(now);this.lines.push('ai',action.text,now);hooks.caption('ai',action.text,'delta');break;
   case 'delegation':break; // Submission follows the transcript, not the model's decision.
   case 'usage':this.usage.provider(action.seconds);break;
   case 'closed':this.usage.end(action.seconds);if(!this.stopped&&!this.closing)hooks.error('GPT-Live 세션이 끝났습니다 ('+action.reason+').');this.teardown();break;
   case 'error':hooks.error(action.message);break;
  }
 }
 private settle(all=false){
  for(const line of this.lines.close(Date.now(),all)){
   this.options.hooks.caption(line.who,'','final');
   if(line.who==='user'){
    if(this.local)this.journal.exchange(this.local.text,'',this.local.key);this.local=null;
    const at=Date.now(),kind=voiceUtterance(line.text),key=crypto.randomUUID(),mark=this.log.take(at);this.log.recognized(mark,at);
    if(kind==='request')this.journal.submit(line.text,key,()=>this.log.handed(mark,Date.now()));
    else if(kind==='local')this.local={text:line.text,key};
    else this.journal.exchange(line.text,'',key);
   }else if(this.local){this.journal.exchange(this.local.text,line.text.slice(0,2000),this.local.key);this.local=null;}
  }
 }
 private tick(){
  if(this.stopped)return;
  this.settle();
  if(this.channel?.readyState==='open')while(this.typed.length){const text=this.typed.shift()!;for(const chunk of commentaryChunks('Typed context only, do not answer: '+text))this.send(gptLiveAppend(null,chunk,true));}
  const now=Date.now(),user=this.lines.lastAt('user'),ai=this.lines.lastAt('ai');
  const hearing=user!==null&&now-user<1200,speaking=ai!==null&&now-ai<1200;
  this.show(hearing?'hearing':speaking?'speaking':'listening');
  if(!hearing&&!speaking&&this.pending.length&&this.channel?.readyState==='open'){
   this.options.hooks.agent(null);
   for(const chunk of commentaryChunks('Verified main-agent result: '+this.pending.shift()!))this.send(gptLiveAppend(null,chunk));
  }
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
  this.stopped=true;this.settle();if(this.local)this.journal.exchange(this.local.text,'',this.local.key);this.journal.stop();
  // Graceful close: the microphone stops now; the connection stays until session.closed (final usage) or 5 s.
  this.mic?.setMuted(true);
  if(this.channel?.readyState==='open'){this.closing=true;this.send(gptLiveClose());setTimeout(()=>this.teardown(),5000);}
  else this.teardown();
 }
}

export function createEngine(engine:VoiceLiveEngine,options:EngineOptions):LiveEngine{
 return engine==='realtime-openai'?new OpenAiRealtimeEngine(options):engine==='realtime-gemini'?new GeminiLiveEngine(options):engine==='gpt-live'?new GptLiveEngine(options):new PipelineEngine(options);
}
