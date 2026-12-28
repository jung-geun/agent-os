/*
 * Pure parts of the live voice mode (no DOM): choosing microphones and speakers, the voice activity detector, PCM helpers, the NDJSON
 * reader of the turn stream and the translation of OpenAI Realtime / Gemini Live events, including the ask_agent / get_status bridge.
 * voice-live-audio.ts and voice-live-engines.ts use them in the browser; tests use them directly.
 */

import type {VoiceCallTurn} from '@agent-os/contracts/voice-live';

// ---- Devices ----

export interface DeviceInfo {deviceId:string;kind:string;label:string;groupId?:string}
export interface DeviceOption {id:string;label:string}
export type DeviceKind='audioinput'|'audiooutput';
export const deviceStorageKeys={audioinput:'agentos.voiceLive.input',audiooutput:'agentos.voiceLive.output'} as const;

/**
 * The choices of one kind of device. Browsers list a "default" (and on Windows a "communications") alias of a real device; the alias
 * stays first as "기본 장치". Before microphone permission labels are empty: they become "마이크 1", "스피커 2" … and `labelsHidden` says so.
 */
export function deviceOptions(devices:readonly DeviceInfo[],kind:DeviceKind):{options:DeviceOption[];labelsHidden:boolean}{
 const own=devices.filter(device=>device.kind===kind);
 const noun=kind==='audioinput'?'마이크':'스피커';
 const labelsHidden=own.length>0&&own.every(device=>!device.label);
 const options:DeviceOption[]=[],seen=new Set<string>();
 let number=0;
 for(const device of own){
  if(device.deviceId==='communications')continue;
  const id=device.deviceId||'default';
  if(seen.has(id))continue;
  seen.add(id);
  if(id==='default'){options.unshift({id,label:'기본 장치'+(device.label?' ('+device.label.replace(/^(Default|기본값)\s*-\s*/i,'')+')':'')});continue;}
  number++;
  options.push({id,label:device.label||noun+' '+number});
 }
 if(!options.length&&kind==='audiooutput')options.push({id:'default',label:'기본 장치'});
 return {options,labelsHidden};
}
/** The remembered device when it is still there, else the default alias, else the first one. */
export function pickDevice(options:readonly DeviceOption[],saved:string|null|undefined):string{
 if(saved&&options.some(option=>option.id===saved))return saved;
 return options.find(option=>option.id==='default')?.id??options[0]?.id??'';
}
export function readDeviceChoice(storage:Pick<Storage,'getItem'>|null|undefined,kind:DeviceKind):string|null{
 try{return storage?.getItem(deviceStorageKeys[kind])??null;}catch{return null;}
}
export function writeDeviceChoice(storage:Pick<Storage,'setItem'>|null|undefined,kind:DeviceKind,id:string){
 try{storage?.setItem(deviceStorageKeys[kind],id);}catch{/* private mode */}
}
/** getUserMedia audio constraints for a chosen microphone, with echo cancellation on (needed for barge-in while speaking). */
export function microphoneConstraints(deviceId:string):MediaTrackConstraints{
 return {...deviceId&&deviceId!=='default'?{deviceId:{exact:deviceId}}:{},echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1};
}
/** Whether the browser can send audio to a chosen speaker: HTMLMediaElement.setSinkId (Chrome, Edge, Firefox) — Safari cannot. */
export function sinkSupported(scope:{HTMLMediaElement?:{prototype:object}}|undefined):boolean{
 return !!scope?.HTMLMediaElement&&'setSinkId' in scope.HTMLMediaElement.prototype;
}
/** Browsers give the microphone only to secure pages (HTTPS or localhost). */
export function insecureNote(secure:boolean,hostname:string):string|null{
 if(secure||['localhost','127.0.0.1','[::1]','::1'].includes(hostname))return null;
 return '이 페이지가 HTTPS가 아니라서 브라우저가 마이크를 막습니다. HTTPS 주소(원격 접속)나 이 컴퓨터의 localhost로 여세요.';
}

// ---- Voice activity ----

export type Sensitivity='low'|'medium'|'high';
export interface VadConfig {
 /** RMS level (0..1) that starts speech; the adaptive noise floor can raise it. */
 startLevel:number;
 /** Level under which a frame counts as silence. */
 stopLevel:number;
 /** Voice must last this long to count (coughs and clicks do not). */
 minSpeechMs:number;
 /** Silence that ends an utterance. */
 silenceMs:number;
 /** An utterance is cut here. */
 maxUtteranceMs:number;
}
/** While the assistant speaks, the start level is higher (its own voice may leak past echo cancellation): a barge-in needs real speech. */
export function vadConfig(sensitivity:Sensitivity,assistantSpeaking=false):VadConfig{
 const base={low:{startLevel:0.05,stopLevel:0.025,minSpeechMs:250,silenceMs:900},medium:{startLevel:0.03,stopLevel:0.015,minSpeechMs:180,silenceMs:700},high:{startLevel:0.018,stopLevel:0.009,minSpeechMs:140,silenceMs:600}}[sensitivity];
 return {...base,...assistantSpeaking?{startLevel:base.startLevel*2.2,minSpeechMs:base.minSpeechMs+120}:{},maxUtteranceMs:55_000};
}
export type VadPhase='silence'|'onset'|'speech';
export interface VadState {phase:VadPhase;onsetAt:number;speechAt:number;voiceAt:number;noise:number}
export type VadEvent='start'|'end'|null;
export const vadInit=():VadState=>({phase:'silence',onsetAt:0,speechAt:0,voiceAt:0,noise:0.005});
/**
 * One step of the detector with the level of the newest frame. `start` when voice has lasted `minSpeechMs`, `end` after `silenceMs` of
 * silence or at `maxUtteranceMs`. The noise floor follows quiet frames, so a noisy room needs louder speech.
 */
export function vadStep(state:VadState,level:number,now:number,config:VadConfig):{state:VadState;event:VadEvent}{
 const start=Math.max(config.startLevel,state.noise*3),stop=Math.max(config.stopLevel,state.noise*1.6);
 if(state.phase==='silence'){
  const noise=level<start?state.noise*0.95+Math.min(level,0.2)*0.05:state.noise;
  if(level>=start)return {state:{...state,noise,phase:'onset',onsetAt:now,voiceAt:now},event:null};
  return {state:{...state,noise},event:null};
 }
 if(state.phase==='onset'){
  if(level<stop)return {state:{...state,phase:'silence'},event:null};
  if(now-state.onsetAt>=config.minSpeechMs)return {state:{...state,phase:'speech',speechAt:state.onsetAt,voiceAt:now},event:'start'};
  return {state:{...state,voiceAt:level>=stop?now:state.voiceAt},event:null};
 }
 const voiceAt=level>=stop?now:state.voiceAt;
 if(now-voiceAt>=config.silenceMs||now-state.speechAt>=config.maxUtteranceMs)return {state:{...state,phase:'silence',voiceAt},event:'end'};
 return {state:{...state,voiceAt},event:null};
}
export function rms(frame:Float32Array):number{
 let sum=0;
 for(let index=0;index<frame.length;index++)sum+=frame[index]!*frame[index]!;
 return frame.length?Math.sqrt(sum/frame.length):0;
}

// ---- PCM ----

export function downsample(input:Float32Array,from:number,to:number):Float32Array{
 if(from===to)return input;
 const ratio=from/to,length=Math.floor(input.length/ratio),output=new Float32Array(length);
 for(let index=0;index<length;index++){
  // Averages the source samples of each output sample (a cheap low-pass against aliasing).
  const begin=Math.floor(index*ratio),end=Math.min(input.length,Math.floor((index+1)*ratio));
  let sum=0;for(let at=begin;at<end;at++)sum+=input[at]!;
  output[index]=end>begin?sum/(end-begin):input[begin]??0;
 }
 return output;
}
export function floatTo16(input:Float32Array):Int16Array{
 const output=new Int16Array(input.length);
 for(let index=0;index<input.length;index++){const value=Math.max(-1,Math.min(1,input[index]!));output[index]=value<0?value*0x8000:value*0x7fff;}
 return output;
}
export function int16ToFloat(input:Int16Array):Float32Array{
 const output=new Float32Array(input.length);
 for(let index=0;index<input.length;index++)output[index]=input[index]!/0x8000;
 return output;
}
export function encodeWav(samples:Int16Array,sampleRate:number):Uint8Array{
 const bytes=new Uint8Array(44+samples.byteLength),view=new DataView(bytes.buffer);
 const text=(at:number,value:string)=>{for(let index=0;index<value.length;index++)bytes[at+index]=value.charCodeAt(index);};
 text(0,'RIFF');view.setUint32(4,36+samples.byteLength,true);text(8,'WAVEfmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
 view.setUint32(24,sampleRate,true);view.setUint32(28,sampleRate*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);text(36,'data');view.setUint32(40,samples.byteLength,true);
 bytes.set(new Uint8Array(samples.buffer,samples.byteOffset,samples.byteLength),44);
 return bytes;
}
export function toBase64(bytes:Uint8Array):string{
 let binary='';
 for(let at=0;at<bytes.length;at+=0x8000)binary+=String.fromCharCode(...bytes.subarray(at,at+0x8000));
 return btoa(binary);
}
export function fromBase64(value:string):Uint8Array{
 const binary=atob(value),bytes=new Uint8Array(binary.length);
 for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index);
 return bytes;
}
/** Base64 little-endian PCM16 (Gemini output) as float samples. */
export function pcm16Base64ToFloat(value:string):Float32Array{
 const bytes=fromBase64(value);
 return int16ToFloat(new Int16Array(bytes.buffer,bytes.byteOffset,Math.floor(bytes.byteLength/2)));
}

/** Keeps the newest `capacity` samples: the moments before speech was detected (so the first syllable is not cut). */
export class SampleRing {
 private data:Float32Array;private size=0;private at=0;
 constructor(readonly capacity:number){this.data=new Float32Array(capacity);}
 push(frame:Float32Array){for(let index=0;index<frame.length;index++){this.data[this.at]=frame[index]!;this.at=(this.at+1)%this.capacity;if(this.size<this.capacity)this.size++;}}
 take():Float32Array{const out=new Float32Array(this.size),begin=(this.at-this.size+this.capacity)%this.capacity;for(let index=0;index<this.size;index++)out[index]=this.data[(begin+index)%this.capacity]!;this.size=0;return out;}
}
export function concatFloat(parts:readonly Float32Array[]):Float32Array{
 const out=new Float32Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;
 for(const part of parts){out.set(part,at);at+=part.length;}
 return out;
}

// ---- The turn stream ----

/** Splits a stream of text into complete lines (the NDJSON of /voice/live/turn). */
export class LineReader {
 private rest='';
 push(chunk:string):string[]{this.rest+=chunk;const lines=this.rest.split('\n');this.rest=lines.pop()??'';return lines.filter(line=>line.trim());}
 end():string[]{const last=this.rest.trim();this.rest='';return last?[last]:[];}
}

// ---- Realtime engines ----

export type RealtimeAction=
 |{kind:'ready'}
 |{kind:'user_transcript';text:string;final:boolean;id?:string;append?:boolean}
 |{kind:'assistant_transcript';text:string;final:boolean}
 |{kind:'function_call';callId:string;name:string;args:Record<string,unknown>}
 |{kind:'user_speaking'}
 |{kind:'user_end'}
 |{kind:'assistant_speaking';on:boolean}
 |{kind:'interrupted'}
 |{kind:'turn_complete'}
 |{kind:'audio';data:string;rate:number}
 |{kind:'error';message:string};

const parseArgs=(value:unknown):Record<string,unknown>=>{
 if(value&&typeof value==='object')return value as Record<string,unknown>;
 if(typeof value!=='string'||!value.trim())return {};
 try{const parsed:unknown=JSON.parse(value);return parsed&&typeof parsed==='object'?parsed as Record<string,unknown>:{};}catch{return {};}
};
/**
 * What an OpenAI Realtime server event (data channel) means for the page. Function calls are read from `response.done` (one event with all
 * the calls of a response); transcripts from the input transcription and the output audio transcript (GA and beta names).
 */
export function openAiActions(event:{type?:unknown;[key:string]:unknown}):RealtimeAction[]{
 const type=String(event.type??'');
 switch(type){
  case 'session.created':return [{kind:'ready'}];
  case 'conversation.item.input_audio_transcription.delta':return typeof event.delta==='string'?[{kind:'user_transcript',text:event.delta,final:false}]:[];
  case 'conversation.item.input_audio_transcription.completed':return typeof event.transcript==='string'?[{kind:'user_transcript',text:event.transcript,final:true,...typeof event.item_id==='string'?{id:event.item_id}:{}}]:[];
  case 'response.output_audio_transcript.delta':case 'response.audio_transcript.delta':return typeof event.delta==='string'?[{kind:'assistant_transcript',text:event.delta,final:false}]:[];
  case 'response.output_audio_transcript.done':case 'response.audio_transcript.done':return typeof event.transcript==='string'?[{kind:'assistant_transcript',text:event.transcript,final:true}]:[];
  case 'input_audio_buffer.speech_stopped':return [{kind:'user_end'}];
  case 'input_audio_buffer.speech_started':return [{kind:'user_speaking'}];
  case 'output_audio_buffer.started':return [{kind:'assistant_speaking',on:true}];
  case 'output_audio_buffer.stopped':case 'output_audio_buffer.cleared':return [{kind:'assistant_speaking',on:false}];
  case 'response.done':{
   const output=(event.response as {output?:unknown[]}|undefined)?.output??[];
   const calls=output.flatMap(item=>{
    const value=item as {type?:string;call_id?:string;name?:string;arguments?:unknown};
    return value?.type==='function_call'&&value.call_id&&value.name?[{kind:'function_call' as const,callId:value.call_id,name:value.name,args:parseArgs(value.arguments)}]:[];
   });
   return [...calls,{kind:'turn_complete'}];
  }
  case 'error':return [{kind:'error',message:String((event.error as {message?:string}|undefined)?.message??'OpenAI 오류')}];
  default:return [];
 }
}
export const openAiFunctionOutput=(callId:string,output:unknown)=>[
 {type:'conversation.item.create',item:{type:'function_call_output',call_id:callId,output:JSON.stringify(output)}},
 {type:'response.create'},
];
/** A message the page adds to the realtime conversation (a late agent result) and asks the model to answer. */
export const openAiInject=(text:string)=>[
 {type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_text',text}]}},
 {type:'response.create'},
];

/** What one Gemini Live server message means for the page. */
export function geminiActions(message:Record<string,unknown>):RealtimeAction[]{
 const out:RealtimeAction[]=[];
 if(message.setupComplete)out.push({kind:'ready'});
 const content=message.serverContent as {modelTurn?:{parts?:{inlineData?:{data?:string;mimeType?:string};text?:string}[]};inputTranscription?:{text?:string;finished?:boolean};outputTranscription?:{text?:string};interrupted?:boolean;turnComplete?:boolean}|undefined;
 if(content){
  if(content.inputTranscription?.text||content.inputTranscription?.finished)out.push({kind:'user_transcript',text:content.inputTranscription.text??'',final:content.inputTranscription.finished===true,...content.inputTranscription.finished?{append:true}:{}});
  if(content.outputTranscription?.text)out.push({kind:'assistant_transcript',text:content.outputTranscription.text,final:false});
  for(const part of content.modelTurn?.parts??[])if(part.inlineData?.data)out.push({kind:'audio',data:part.inlineData.data,rate:Number(/rate=(\d+)/.exec(part.inlineData.mimeType??'')?.[1]??24000)});
  if(content.interrupted)out.push({kind:'interrupted'});
  if(content.turnComplete)out.push({kind:'turn_complete'});
 }
 const calls=(message.toolCall as {functionCalls?:{id?:string;name?:string;args?:unknown}[]}|undefined)?.functionCalls??[];
 for(const call of calls)if(call.name)out.push({kind:'function_call',callId:call.id??call.name,name:call.name,args:parseArgs(call.args)});
 const error=message.error as {message?:string}|undefined;
 if(error)out.push({kind:'error',message:error.message??'Gemini 오류'});
 return out;
}
export const geminiToolResponse=(callId:string,name:string,output:unknown)=>({toolResponse:{functionResponses:[{id:callId,name,response:{output}}]}});
export const geminiInject=(text:string,turnComplete=true)=>({clientContent:{turns:[{role:'user',parts:[{text}]}],turnComplete}});
export const geminiAudio=(base64:string)=>({realtimeInput:{audio:{data:base64,mimeType:'audio/pcm;rate=16000'}}});

// ---- GPT-Live (full duplex, client delegation) ----

/**
 * What one GPT-Live data-channel event means for the page. Transcripts come as deltas with session-timeline times and no turn end;
 * a delegation carries only its id (the request is in the transcript); usage is cumulative billable seconds.
 * https://developers.openai.com/api/docs/guides/live-conversations, /api/docs/guides/live-delegation,
 * /api/reference/resources/live/primary-websocket
 */
export type GptLiveAction=
 |{kind:'ready';sessionId:string|null}
 |{kind:'user_transcript';text:string}
 |{kind:'assistant_transcript';text:string}
 |{kind:'delegation';id:string}
 |{kind:'usage';seconds:number}
 |{kind:'closed';seconds:number|null;reason:string}
 |{kind:'error';message:string;code:string|null};
export function gptLiveActions(event:{type?:unknown;[key:string]:unknown}):GptLiveAction[]{
 switch(String(event.type??'')){
  case 'session.started':{const id=(event.session as {id?:unknown}|undefined)?.id;return [{kind:'ready',sessionId:typeof id==='string'?id:null}];}
  case 'session.input_transcript.delta':return typeof event.delta==='string'&&event.delta?[{kind:'user_transcript',text:event.delta}]:[];
  case 'session.output_transcript.delta':return typeof event.delta==='string'&&event.delta?[{kind:'assistant_transcript',text:event.delta}]:[];
  case 'session.delegation.created':{
   const delegation=event.delegation as {id?:unknown;target?:unknown}|undefined;
   return typeof delegation?.id==='string'&&(delegation.target===undefined||delegation.target==='client')?[{kind:'delegation',id:delegation.id}]:[];
  }
  case 'session.usage.updated':{const seconds=(event.usage as {seconds?:unknown}|undefined)?.seconds;return typeof seconds==='number'&&Number.isFinite(seconds)?[{kind:'usage',seconds}]:[];}
  case 'session.closed':{const seconds=(event.usage as {seconds?:unknown}|undefined)?.seconds;return [{kind:'closed',seconds:typeof seconds==='number'&&Number.isFinite(seconds)?seconds:null,reason:String(event.reason??'unknown')}];}
  case 'error':{const error=event.error as {message?:unknown;code?:unknown}|undefined;return [{kind:'error',message:String(error?.message??'GPT-Live 오류'),code:typeof error?.code==='string'?error.code:null}];}
  default:return [];
 }
}
/** Each append takes at most 500 tokens (live-delegation "Send the right kind of update"): Korean text is cut well under that. */
export function commentaryChunks(text:string,max=600,limit=3):string[]{
 const out:string[]=[];let rest=text.replace(/```[\s\S]*?```/g,' ').replace(/\s+/g,' ').trim();
 while(rest&&out.length<limit){
  if(rest.length<=max){out.push(rest);break;}
  const head=rest.slice(0,max),cut=Math.max(head.lastIndexOf('. '),head.lastIndexOf('다. '),head.lastIndexOf('? '),head.lastIndexOf('! '));
  const at=cut>max/2?cut+2:max;
  out.push(rest.slice(0,at).trim());rest=rest.slice(at).trim();
 }
 if(rest&&out.length===limit)out[limit-1]=out[limit-1]!.slice(0,max-1)+'…';
 return out;
}
let gptEvent=0;
const gptEventId=(kind:string)=>'agentos_'+kind+'_'+Date.now().toString(36)+'_'+(++gptEvent);
/** A result GPT-Live should say (paraphrased) for a delegation, or (`quiet`) progress it may use without saying it now. */
export const gptLiveAppend=(delegationId:string|null,content:string,quiet=false)=>({type:quiet?'session.thinking.append':'session.commentary.append',event_id:gptEventId(quiet?'thinking':'commentary'),delegation_id:delegationId,content});
export const gptLiveClose=()=>({type:'session.close',event_id:gptEventId('close')});

/**
 * GPT-Live transcripts have no turn end: a speaker's line closes after `gapMs` without new words from them (or when flushed, e.g. as a
 * delegation starts). Both speakers' lines grow independently (full duplex).
 */
export interface TranscriptLine {who:'user'|'ai';text:string}
export class TranscriptLines {
 private open:Record<'user'|'ai',{text:string;at:number}|null>={user:null,ai:null};
 constructor(private readonly gapMs=1500){}
 push(who:'user'|'ai',text:string,at:number){const line=this.open[who];if(line){line.text+=text;line.at=at;}else this.open[who]={text,at};}
 /** Lines idle for `gapMs` at `at` (or all with `all`), closed and returned (empty ones dropped). */
 close(at:number,all=false):TranscriptLine[]{
  const out:TranscriptLine[]=[];
  for(const who of ['user','ai'] as const){const line=this.open[who];if(line&&(all||at-line.at>=this.gapMs)){this.open[who]=null;if(line.text.trim())out.push({who,text:line.text.trim()});}}
  return out;
 }
 lastAt(who:'user'|'ai'){return this.open[who]?.at??null;}
}
/** What the agent is asked for a delegation: the owner's words since the previous one (else their last line) and the recent talk as context. */
export function delegationRequest(since:readonly TranscriptLine[],history:readonly TranscriptLine[]):{request:string;context:string}{
 const said=since.filter(line=>line.who==='user').map(line=>line.text).join(' ').trim();
 const request=(said||[...history].reverse().find(line=>line.who==='user')?.text||'').slice(-2000);
 const context=history.slice(-20).map(line=>(line.who==='user'?'사용자: ':'AI: ')+line.text).join('\n');
 return {request,context:context.length>3800?context.slice(-3800):context};
}
/** Lines waiting to be recorded in the chat: sent when there are `size` of them or the oldest has waited `waitMs`. */
export class TranscriptBatch {
 private lines:TranscriptLine[]=[];private since=0;
 constructor(private readonly size=10,private readonly waitMs=30_000){}
 add(lines:readonly TranscriptLine[],at:number){if(!lines.length)return;if(!this.lines.length)this.since=at;this.lines.push(...lines);}
 due(at:number){return this.lines.length>=this.size||this.lines.length>0&&at-this.since>=this.waitMs;}
 take():TranscriptLine[]{const out=this.lines.splice(0,60);return out;}
 get pending(){return this.lines.length;}
}

// ---- "말하는 도중 시작" ----

/** Letters and digits heard so far (the server counts the same way for earlyStartChars). */
export function earlyLength(text:string):number{return text.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,'').length;}

export interface AgentTurnResult {state:string;text:string}
export type AskAgent=(request:string,context:string,onStatus:(text:string)=>void)=>Promise<AgentTurnResult>;
/**
 * The realtime model's functions. `ask_agent` starts an AgentOS run (with the voice conversation since the previous request as context)
 * and waits up to `waitMs` for its answer; a longer run answers "still running" at once and its result is pushed into the conversation
 * later through `onLate`, so the model can tell the owner without being asked. `get_status` says what the agent is doing.
 */
export class LiveToolBridge {
 private lines:string[]=[];
 private running:{request:string;doing:string;startedAt:number}|null=null;
 private last:AgentTurnResult|null=null;
 constructor(private readonly ask:AskAgent,private readonly hooks:{onStatus?:(text:string|null)=>void;onLate?:(text:string)=>void}={},private readonly waitMs=20_000,private readonly now:()=>number=Date.now){}
 note(who:'user'|'assistant',text:string){const value=text.trim();if(value)this.lines.push((who==='user'?'사용자: ':'AI: ')+value);if(this.lines.length>40)this.lines.splice(0,this.lines.length-40);}
 get busy(){return this.running!==null;}
 private context(){const text=this.lines.join('\n');this.lines=[];return text.length>3800?text.slice(-3800):text;}
 async call(name:string,args:Record<string,unknown>):Promise<Record<string,unknown>>{
  if(name==='get_status'){
   if(this.running)return {status:'running',request:this.running.request,doing:this.running.doing||'작업 중',seconds:Math.round((this.now()-this.running.startedAt)/1000)};
   return this.last?{status:'idle',lastState:this.last.state,lastResult:clip(this.last.text)}:{status:'idle'};
  }
  if(name!=='ask_agent')return {error:'unknown function '+name};
  const request=typeof args.request==='string'?args.request.trim():'';
  if(!request)return {error:'request is empty'};
  const running={request,doing:'',startedAt:this.now()};
  this.running=running;this.hooks.onStatus?.('요청을 보냈습니다');
  const job=this.ask(request,this.context(),text=>{running.doing=text;this.hooks.onStatus?.(text);}).then(
   result=>{this.last=result;return result;},
   (error:unknown)=>{const result={state:'failed',text:error instanceof Error?error.message:String(error)};this.last=result;return result;},
  ).finally(()=>{if(this.running===running){this.running=null;this.hooks.onStatus?.(null);}});
  let late=false;
  const timer=new Promise<null>(resolve=>setTimeout(()=>resolve(null),this.waitMs));
  const first=await Promise.race([job,timer]);
  if(first)return {status:first.state,answer:clip(first.text)};
  late=true;
  void job.then(result=>{if(late)this.hooks.onLate?.('[AgentOS 에이전트 작업 결과 — 사용자에게 짧게 알려 주세요] 요청: '+request+'\n상태: '+result.state+'\n결과: '+clip(result.text));});
  return {status:'running',note:'The agent is still working. Tell the owner it is in progress; the result will be added to this conversation when it is done.'};
 }
}
const clip=(text:string)=>text.length>3000?text.slice(0,3000)+'…':text;

// ---- Several requests in a row ----

/**
 * The order in which spoken requests are handed over: the order in which they were said ("그거 취소해" must follow what it is about).
 * Only recognising their words overlaps, at most `atOnce` at a time and first come, first served.
 */
export class SpokenOrder {
 private last=Promise.resolve();private open=0;private busy=0;
 private readonly waiting:(()=>void)[]=[];
 constructor(private readonly atOnce:number){}
 /** The next place. `ahead`: an earlier request is not handed over yet; `before` resolves when it is, or failed; `leave` lets the next one go. */
 enter():{ahead:boolean;before:Promise<void>;leave:()=>void}{
  const before=this.last,ahead=this.open>0;
  const {promise,resolve}=Promise.withResolvers<void>();
  this.last=promise;this.open++;
  let left=false;
  return {ahead,before,leave:()=>{if(left)return;left=true;this.open--;resolve();}};
 }
 async recognise<T>(job:()=>Promise<T>):Promise<T>{
  if(this.busy<this.atOnce)this.busy++;
  else await new Promise<void>(resolve=>this.waiting.push(resolve));
  try{return await job();}
  finally{const next=this.waiting.shift();if(next)next();else this.busy--;} // The place passes on without being free in between.
 }
}

// ---- Diagnosis of a call: numbers and names per turn, never words or sound ----

export type VoiceFacts=Pick<VoiceCallTurn,'model'|'voice'|'sampleRate'|'deviceRate'|'reconnects'>;
export interface TurnMark {
 n:number;turn:VoiceCallTurn;endedAt:number|null;transcriptAt:number|null;acceptedAt:number|null;soundAt:number|null;
 /** Its words are complete: the next end of speech is another turn. */
 taken:boolean;
}
/** Speech that goes on within this time is the same turn (the engines' detectors end it at shorter pauses). */
const turnGapMs=1500;
const callMs=(value:number)=>value>=0&&value<=300_000?Math.round(value):null;
/** The turns of a call as an engine sees them. All times are of one clock (`at`, ms). `facts` hold what the voice is made with now. */
export class TurnLog {
 private n=-1;private current:TurnMark|null=null;private waiting=false;
 readonly facts:VoiceFacts={model:null,voice:null,sampleRate:null,deviceRate:null,reconnects:0};
 constructor(private readonly engine:VoiceCallTurn['engine'],private readonly emit?:(n:number,turn:VoiceCallTurn)=>void){}
 private tell(mark:TurnMark){this.emit?.(mark.n,{...mark.turn});}
 private newMark(endedAt:number|null){
  return {n:++this.n,turn:{engine:this.engine,...this.facts,firstAudioMs:null,handoverMs:null,transcriptMs:null,queueMs:null,acceptanceMs:null,acceptedToAudioMs:null},endedAt,transcriptAt:null,acceptedAt:null,soundAt:null,taken:false};
 }
 /** The owner speaks again: a sound from now on does not answer what was said before. */
 started(){this.waiting=false;}
 /** The owner's words ended at `at`. */
 ended(at:number){
  if(!this.current||this.current.taken||this.current.endedAt===null||at-this.current.endedAt>=turnGapMs)this.current=this.newMark(at);
  this.current.endedAt=at;this.waiting=this.current.soundAt===null;
  this.tell(this.current);
 }
 /** The voice became audible (or the provider's nearest signal); pipeline playback identifies its own turn. */
 sound(at:number,mark=this.waiting?this.current:null){
  if(!mark||mark.soundAt!==null)return;
  if(mark===this.current)this.waiting=false;
  mark.soundAt=at;
  Object.assign(mark.turn,this.facts,{firstAudioMs:mark.endedAt===null?null:callMs(at-mark.endedAt),acceptedToAudioMs:mark.acceptedAt===null?null:callMs(at-mark.acceptedAt)});
  this.tell(mark);
 }
 /** The words/capture are complete. Do not invent an end-of-speech timestamp if a provider only supplies text. */
 take(at:number,estimateEnd=true):TurnMark{
  if(!this.current||this.current.taken){
   if(estimateEnd)this.ended(at);
   else{this.current=this.newMark(null);this.waiting=true;this.tell(this.current);}
  }
  this.current!.taken=true;return this.current!;
 }
 queued(mark:TurnMark,ms:number){mark.turn.queueMs=callMs(ms);this.tell(mark);}
 recognized(mark:TurnMark,at:number){
  if(mark.transcriptAt!==null)return;
  mark.transcriptAt=at;mark.turn.transcriptMs=mark.endedAt===null?null:callMs(at-mark.endedAt);this.tell(mark);
 }
 handed(mark:TurnMark,at:number){
  if(mark.acceptedAt!==null)return;
  mark.acceptedAt=at;mark.turn.handoverMs=mark.endedAt===null?null:callMs(at-mark.endedAt);
  mark.turn.acceptanceMs=mark.transcriptAt===null?null:callMs(at-mark.transcriptAt);
  this.tell(mark);
 }
}
export const callMedian=(values:readonly (number|null)[]):number|null=>{
 const sorted=values.filter((value):value is number=>value!==null).sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
 return sorted.length?Math.round(sorted.length%2?sorted[mid]!:(sorted[mid-1]!+sorted[mid]!)/2):null;
};
/** What is different from the turn before, in words; unknown values are never called a change. */
export function turnChanges(before:VoiceCallTurn|undefined,now:VoiceCallTurn):string[]{
 const names={engine:'엔진',model:'모델',voice:'목소리',sampleRate:'소리 형식',deviceRate:'소리 장치'} as const;
 return !before?[]:(Object.keys(names) as (keyof typeof names)[]).filter(key=>before[key]!==null&&now[key]!==null&&before[key]!==now[key]).map(key=>names[key]);
}

// ---- Pipeline without server speech: the browser's own recognition and voice ----

export interface BrowserSpeechSupport {stt:boolean;tts:boolean}
export interface PipelinePlan {
 ok:boolean;
 /** Where the words are recognised / where the answer is spoken. */
 stt:'server'|'browser'|null;tts:'server'|'browser'|null;
 /** The engine line shown under "일반 (모든 모델)": what is used and what it means for privacy and devices. */
 note:string;
 /** What is missing here and what does it instead, said in the call itself; null when the server does both. */
 instead:string|null;
 /** What is missing, how to get it and what works without it (when `ok` is false). */
 reason?:string;
}
/**
 * What the "일반" engine uses: the server's speech-to-text and speech (API keys, local whisper, macOS say) when it has them, else the
 * browser's SpeechRecognition / speechSynthesis. Chrome sends recognised speech to Google's servers; the browser voice cannot be sent to
 * a chosen output device (setSinkId applies only to media elements), and the browser recognition always listens on the default microphone.
 */
export function pipelinePlan(server:{ok:boolean;reason?:string|undefined;stt:readonly string[];tts:string|null},browser:BrowserSpeechSupport,chrome=false):PipelinePlan{
 const stt=server.stt.length?'server' as const:browser.stt?'browser' as const:null;
 const tts=server.tts?'server' as const:browser.tts?'browser' as const:null;
 const base='말 → 받아쓰기 → 이 대화의 에이전트 → 문장마다 음성. 구독 모델(Claude 등)로도 동작합니다.';
 if(!stt||!tts){
  const missing=[!stt?'음성 인식':'',!tts?'음성 읽기':''].filter(Boolean).join('·');
  const ways=['API 키를 연결하거나',...!stt?['이 컴퓨터에 Whisper를 설치하거나','Chrome·Edge·Safari로 여세요']:['이 컴퓨터에 시스템 음성을 설치하세요']];
  return {ok:false,stt,tts,note:base,instead:null,
   reason:'통화할 수 없습니다. '+missing+' 기능이 AgentOS에도 이 브라우저에도 없습니다. '+(server.reason?server.reason+' ':'')+ways.join(' ')+'. 메인에 글로 보내는 것은 됩니다.'};
 }
 const instead=[
  stt==='browser'?'음성 인식(API 키나 Whisper)이 없어 브라우저가 대신 받아씁니다. '+(chrome?'Chrome은 말소리를 Google 서버로 보냅니다.':'말소리가 브라우저 회사로 갈 수 있습니다.'):'',
  tts==='browser'?'음성 읽기(API 키나 시스템 음성)가 없어 브라우저 목소리로 읽습니다.':'',
 ].filter(Boolean).join(' ');
 return {ok:true,stt,tts,note:instead?base+' '+instead:base,instead:instead||null};
}
export type CallEngine='pipeline'|'realtime-openai'|'realtime-gemini'|'gpt-live';
export const callEngineNames:Record<CallEngine,string>={pipeline:'일반',"realtime-openai":'OpenAI Realtime','realtime-gemini':'Gemini Live','gpt-live':'GPT-Live'};
export interface CallChoice {
 /** The engine the call uses, null when none can start. */
 engine:CallEngine|null;
 /** Where the pipeline recognises and speaks (only for the pipeline). */
 plan:{stt:'server'|'browser'|null;tts:'server'|'browser'|null};
 /** Said once: the call uses another engine than the saved one, or the browser's speech for what is missing here; or why it cannot start. */
 note:string|null;
}
/**
 * The engine a call from the composer uses: the one saved in the live settings when it can start (OpenAI Realtime and Gemini Live need an
 * API key; the pipeline works with any agent model, Claude subscriptions included), else the pipeline with a note saying why.
 */
export function callEngine(status:{settings:{engine:CallEngine};engines:{pipeline:{ok:boolean;reason?:string|undefined}}&Partial<Record<CallEngine,{ok:boolean;reason?:string|undefined}>>;pipeline:{stt:readonly string[];tts:string|null}},browser:BrowserSpeechSupport,chrome=false):CallChoice{
 const saved=status.settings.engine,plan=pipelinePlan({ok:status.engines.pipeline.ok,reason:status.engines.pipeline.reason,stt:status.pipeline.stt,tts:status.pipeline.tts},browser,chrome);
 const pipeline={stt:plan.stt,tts:plan.tts};
 if(saved!=='pipeline'&&status.engines[saved]?.ok)return {engine:saved,plan:pipeline,note:null};
 if(plan.ok){
  const other=saved!=='pipeline'?callEngineNames[saved]+'을(를) 쓸 수 없어 일반 엔진으로 연결합니다'+(status.engines[saved]?.reason?': '+status.engines[saved]!.reason:'.'):'';
  return {engine:'pipeline',plan:pipeline,note:[other,plan.instead??''].filter(Boolean).join(' ')||null};
 }
 return {engine:null,plan:pipeline,note:plan.reason??'음성 대화를 시작할 수 없습니다.'};
}
/** Language of the browser recognition and voice: the live setting (ko → ko-KR), else the page's, else Korean. */
export function speechLanguage(setting:string,pageLanguage:string|undefined,navigatorLanguage?:string):string{
 const pick=setting||pageLanguage||navigatorLanguage||'ko';
 const value=pick.trim();
 if(/^[a-z]{2}-[A-Za-z]{2}$/.test(value))return value;
 const map:Record<string,string>={ko:'ko-KR',en:'en-US',ja:'ja-JP',zh:'zh-CN',de:'de-DE',fr:'fr-FR',es:'es-ES'};
 return map[value.slice(0,2).toLowerCase()]??'ko-KR';
}
/** The error of a browser recognition run in words (SpeechRecognitionErrorEvent.error). */
export function speechRecognitionError(code:string):string|null{
 switch(code){
  case 'no-speech':case 'aborted':return null;
  case 'not-allowed':case 'service-not-allowed':return '브라우저 음성 인식이 허용되지 않았습니다. 마이크 권한과 브라우저 설정을 확인하세요.';
  case 'audio-capture':return '브라우저 음성 인식이 마이크를 열지 못했습니다.';
  case 'network':return '브라우저 음성 인식 서비스에 연결하지 못했습니다(인터넷 연결 필요).';
  case 'language-not-supported':return '브라우저 음성 인식이 이 언어를 지원하지 않습니다.';
  default:return '브라우저 음성 인식 오류: '+code;
 }
}
