import {detectLocalTts,linuxSynthesizeWav} from './native-voice-local.ts';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {access,constants,mkdir,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeEvent,NativeRequester} from '@agent-os/contracts/native-agent';
import {geminiLiveVoices,openAiRealtimeVoices,voiceLiveInstructions,VoiceLiveSettings,VoiceLiveSettingsPatch,voiceLiveTools,type VoiceLiveEngine,type VoiceLiveStatus,type VoiceLiveToken} from '@agent-os/contracts/voice-live';
import {openAiVoices,sniffAudio,speechText,type NativeVoice} from './native-voice.ts';

/*
 * Live voice conversation (web "라이브 모드") on the server side:
 *
 * - Realtime engines: the browser talks to the model directly, so the server only mints a short-lived credential with the API key of an
 *   API-key connection (never a subscription login) and returns that credential, never the key:
 *   · OpenAI Realtime: POST /v1/realtime/client_secrets → `ek_…`, used by the browser for POST /v1/realtime/calls (WebRTC SDP).
 *     https://developers.openai.com/api/docs/guides/realtime-webrtc
 *     https://developers.openai.com/api/reference/resources/realtime/subresources/client_secrets/methods/create
 *   · Gemini Live: POST /v1alpha/auth_tokens → `auth_tokens/…`, used as ?access_token= on the BidiGenerateContentConstrained WebSocket.
 *     https://ai.google.dev/gemini-api/docs/ephemeral-tokens and googleapis/js-genai src/tokens.ts, src/live.ts. Ephemeral tokens work, so
 *     no WebSocket proxy is needed.
 *   Both credentials must be used within a minute (OpenAI expires_after 60 s; Gemini newSessionExpireTime 60 s, one use).
 * - Any model ("pipeline"): `speakAgentReply` hands a spoken request to the AgentOS agent of a chat session, follows the run and turns its
 *   reply text into speech sentence by sentence as it streams (the first sentence plays while the agent still writes). It is also meant
 *   for other voice channels (PCM 16/24/48 kHz output).
 */

const settingsKey='native-voice-live-settings';
/** Documented Live models tried when the chosen one is not served (https://ai.google.dev/gemini-api/docs/models, /live-api). */
const geminiLiveFallbackModels=['gemini-2.5-flash-native-audio-preview-12-2025','gemini-3.1-flash-live-preview'];
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export async function readLiveSettings(store:Store):Promise<VoiceLiveSettings>{
 const raw=await store.get(settingsKey);
 if(!raw)return VoiceLiveSettings.parse({});
 try{return VoiceLiveSettings.parse(JSON.parse(raw));}catch{return VoiceLiveSettings.parse({});}
}
export async function writeLiveSettings(store:Store,patch:unknown):Promise<VoiceLiveSettings>{
 const parsed=VoiceLiveSettingsPatch.safeParse(patch);
 if(!parsed.success)throw new AppError('invalid_input','라이브 음성 설정 값이 올바르지 않습니다: '+parsed.error.issues.map(issue=>issue.path.join('.')||'설정').join(', '),422);
 const next=VoiceLiveSettings.parse({...await readLiveSettings(store),...parsed.data});
 await store.set(settingsKey,JSON.stringify(next));
 return next;
}

/** Whether only a subscription login (ChatGPT/Codex, Gemini CLI …) is connected for a provider: realtime needs an API key. */
export async function subscriptionLogins(privateRoot:string|undefined):Promise<{openai:boolean;gemini:boolean}>{
 const found={openai:false,gemini:false};
 if(!privateRoot)return found;
 let names:string[]=[];
 try{names=await readdir(privateRoot);}catch{return found;}
 for(const name of names){
  try{
   const row=z.object({providerId:z.string(),status:z.string(),profiles:z.array(z.object({credential:z.object({type:z.string()}).loose()}).loose()).default([])}).loose()
    .parse(JSON.parse(await readFile(join(privateRoot,name,'connection.json'),'utf8')));
   if(row.status!=='configured')continue;
   const oauth=row.profiles.some(profile=>profile.credential.type!=='api_key');
   if(row.providerId==='openai-codex'||row.providerId==='openai'&&oauth)found.openai=true;
   if(['google-gemini-cli','google-antigravity'].includes(row.providerId)||row.providerId==='google'&&oauth)found.gemini=true;
  }catch{/* not a connection */}
 }
 return found;
}

/** A sliding-window limit of credential mints (each one can start a billed realtime session). */
export class MintLimiter {
 private stamps:number[]=[];
 constructor(private readonly perMinute=6,private readonly perHour=60,private readonly now:()=>number=Date.now){}
 private prune(){const hour=this.now()-3_600_000;this.stamps=this.stamps.filter(stamp=>stamp>hour);}
 left(){this.prune();const minute=this.now()-60_000;return Math.max(0,Math.min(this.perMinute-this.stamps.filter(stamp=>stamp>minute).length,this.perHour-this.stamps.length));}
 take(){if(this.left()<=0)throw new AppError('rate_limited','라이브 연결을 너무 자주 시작했습니다. 잠시 후 다시 시도하세요.',429);this.stamps.push(this.now());}
}

// ---- Sentences ----

/** Speakable text of one sentence (markup removed); empty when nothing would be said. */
export function speakable(sentence:string):string{
 const value=speechText(sentence).replace(/\s+/g,' ').trim();
 return /[\p{L}\p{N}]/u.test(value)&&!/^\p{N}+[.)]?$/u.test(value)?value:'';
}
/**
 * Splits streamed reply text into sentences as it arrives: at . ! ? 。 … followed by a space, at line breaks, or at `max` characters on a
 * word boundary. Code blocks (``` … ```) are never spoken. `push` returns the sentences completed by the new text, `flush` the rest.
 */
export class SentenceSplitter {
 private buffer='';private fence=false;
 constructor(private readonly max=220){}
 push(text:string):string[]{this.buffer+=text;return this.drain(false);}
 flush():string[]{const out=this.drain(true);this.buffer='';this.fence=false;return out;}
 private drain(end:boolean):string[]{
  const out:string[]=[],emit=(value:string)=>{const said=speakable(value);if(said)out.push(said);};
  for(let guard=0;guard<10_000;guard++){
   if(this.fence){
    const close=this.buffer.indexOf('```');
    if(close<0){this.buffer=end?'':this.buffer.slice(-2);break;}
    this.buffer=this.buffer.slice(close+3).replace(/^[^\n]*(\n|$)/,'');this.fence=false;continue;
   }
   const open=this.buffer.indexOf('```');
   const match=/[.!?。！？…]+["'”’)\]]*(?=\s)|\n+/u.exec(this.buffer);
   const cut=match?match.index+match[0].length:-1;
   if(open>=0&&(cut<0||open<cut)){emit(this.buffer.slice(0,open));this.buffer=this.buffer.slice(open+3);this.fence=true;continue;}
   if(cut>=0){emit(this.buffer.slice(0,cut));this.buffer=this.buffer.slice(cut);continue;}
   if(this.buffer.length>this.max){
    const head=this.buffer.slice(0,this.max),space=Math.max(head.lastIndexOf(' '),head.lastIndexOf(','));
    const at=space>this.max/2?space+1:this.max;
    emit(this.buffer.slice(0,at));this.buffer=this.buffer.slice(at);continue;
   }
   if(end){emit(this.buffer);this.buffer='';}
   break;
  }
  return out;
 }
}

// ---- Audio ----

export type ClipFormat='auto'|'wav'|'pcm16';
export type LiveSampleRate=16000|24000|48000;
export interface Clip {data:Buffer;mimeType:string;backend:string;/** For pcm16: the sample rate (mono, signed 16-bit little endian). */sampleRate?:number}

/** Linear resampling of mono signed 16-bit little-endian PCM. */
export function resamplePcm16(pcm:Buffer,from:number,to:number):Buffer{
 if(from===to||pcm.byteLength<4)return pcm;
 const input=new Int16Array(pcm.buffer.slice(pcm.byteOffset,pcm.byteOffset+(pcm.byteLength&~1)));
 const length=Math.max(1,Math.round(input.length*to/from)),output=new Int16Array(length),ratio=from/to;
 for(let index=0;index<length;index++){
  const position=index*ratio,left=Math.floor(position),right=Math.min(input.length-1,left+1),weight=position-left;
  output[index]=Math.round((input[Math.min(left,input.length-1)]!)*(1-weight)+(input[right]!)*weight);
 }
 return Buffer.from(output.buffer);
}
export function wavFromPcm16(pcm:Buffer,sampleRate:number):Buffer{
 const header=Buffer.alloc(44);
 header.write('RIFF',0,'latin1');header.writeUInt32LE(36+pcm.byteLength,4);header.write('WAVEfmt ',8,'latin1');
 header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(sampleRate,24);header.writeUInt32LE(sampleRate*2,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);
 header.write('data',36,'latin1');header.writeUInt32LE(pcm.byteLength,40);
 return Buffer.concat([header,pcm]);
}
/** The PCM samples and rate of a 16-bit mono WAV file (as afconvert writes it). */
export function pcmFromWav(wav:Buffer):{pcm:Buffer;sampleRate:number}{
 if(wav.toString('latin1',0,4)!=='RIFF'||wav.toString('latin1',8,12)!=='WAVE')throw new Error('WAV가 아닙니다');
 let at=12,sampleRate=0;
 while(at+8<=wav.byteLength){
  const id=wav.toString('latin1',at,at+4),size=wav.readUInt32LE(at+4);
  if(id==='fmt ')sampleRate=wav.readUInt32LE(at+12);
  if(id==='data')return {pcm:wav.subarray(at+8,Math.min(wav.byteLength,at+8+size)),sampleRate};
  at+=8+size+(size&1);
 }
 throw new Error('WAV에 소리가 없습니다');
}

const defaultPath=()=>[process.env.PATH??'','/opt/homebrew/bin','/usr/local/bin','/usr/bin'].filter(Boolean).join(delimiter);
const run=(file:string,args:string[],options:{path:string;cwd:string;timeoutMs:number})=>new Promise<void>((resolve,reject)=>{
 execFile(file,args,{env:{PATH:options.path,HOME:homedir(),LANG:'en_US.UTF-8'},cwd:options.cwd,timeout:options.timeoutMs,maxBuffer:1024*1024},error=>error?reject(error):resolve());
});

// ---- The agent ----

/** What speakAgentReply needs of the native agent (NativeAgentService has these). */
export interface LiveAgentPort {
 submit(sessionId:string,input:unknown,requester?:NativeRequester):Promise<{runId:string;state:string;steered?:boolean|undefined}>;
 watch(runId:string,listener:(event:NativeEvent)=>void):Promise<()=>void>;
}
export type SpokenReplyEvent=
 |{type:'run';runId:string;steered:boolean}
 |{type:'status';text:string}
 |{type:'sentence';index:number;text:string}
 |{type:'audio';index:number;clip:Clip}
 |{type:'speech_error';index:number;message:string}
 |{type:'final';state:string;text:string};
export interface SpeakAgentReplyOptions {
 agent:LiveAgentPort;sessionId:string;
 /** The message the agent gets (already transcribed). */
 message:string;idempotencyKey:string;requester?:NativeRequester;
 /** Turns each sentence into audio; without it only text events are made. */
 synthesize?:(text:string,signal:AbortSignal)=>Promise<Clip>;
 signal?:AbortSignal;
 /** How long to follow the run (default 15 minutes); the run itself is never cancelled here. */
 timeoutMs?:number;
 /** Sentences synthesised at the same time (default 2), so the next one is ready when the current one ends. */
 concurrency?:number;
}

/** A short "what it is doing" line for a tool step. */
export function toolStatus(event:NativeEvent,child:boolean):string{
 const name=String(event.payload.name??'도구'),input=event.payload.input as Record<string,unknown>|undefined;
 const detail=input&&typeof input==='object'?String(input.command??input.path??input.query??input.url??input.request??input.task??'').replace(/\s+/g,' ').slice(0,80):'';
 return (child?'하위 에이전트 · ':'')+name+(detail?': '+detail:'');
}

/**
 * Sends `message` to the agent of a chat session (recorded there like a typed message) and follows its run: what it does (status),
 * its reply text as sentences, and — with `synthesize` — the audio of each sentence in order, made while the agent keeps writing. Ends
 * with `final` (the run's state and its final text). Abort the signal to stop listening and speaking; the run keeps going.
 */
export async function* speakAgentReply(options:SpeakAgentReplyOptions):AsyncGenerator<SpokenReplyEvent>{
 const controller=new AbortController(),signal=AbortSignal.any([controller.signal,...options.signal?[options.signal]:[],AbortSignal.timeout(options.timeoutMs??15*60_000)]);
 const accepted=await options.agent.submit(options.sessionId,{message:options.message,idempotencyKey:options.idempotencyKey},options.requester);
 const runId=accepted.runId,steered=accepted.steered===true;
 yield {type:'run',runId,steered};
 const inbox:NativeEvent[]=[];let wake:(()=>void)|null=null;
 const poke=()=>{const resolve=wake;wake=null;resolve?.();};
 const unsubscribe=await options.agent.watch(runId,event=>{inbox.push(event);poke();});
 signal.addEventListener('abort',poke,{once:true});
 const splitter=new SentenceSplitter();
 const speech:{index:number;text:string;job?:Promise<{clip?:Clip;error?:string}>;result?:{clip?:Clip;error?:string}}[]=[];
 const limit=Math.max(1,options.concurrency??2);
 const pump=()=>{
  if(!options.synthesize)return;
  for(const item of speech.slice(0,limit))if(!item.job){
   item.job=options.synthesize(item.text,signal).then(clip=>({clip}),(error:unknown)=>({error:error instanceof Error?error.message:String(error)}));
   void item.job.then(result=>{item.result=result;poke();});
  }
 };
 let index=0,finished=false,state='unknown',finalText='',streamed='',armed=!steered;
 const said=function*(sentences:string[]):Generator<SpokenReplyEvent>{
  for(const text of sentences){
   const item={index:index++,text};
   yield {type:'sentence',index:item.index,text};
   if(options.synthesize){speech.push(item);pump();}
  }
 };
 try{
  for(;;){
   while(speech[0]?.result){
    const head=speech.shift()!;
    yield head.result!.clip?{type:'audio',index:head.index,clip:head.result!.clip}:{type:'speech_error',index:head.index,message:(head.result!.error??'').slice(0,200)};
    pump();
   }
   const event=inbox.shift();
   if(event){
    const mine=event.runId===runId;
    if(mine&&event.type==='run.steered'&&event.payload.key===options.idempotencyKey){armed=true;continue;}
    if(mine&&(event.type==='message.final'||event.type==='message.interim')&&typeof event.payload.text==='string'){
     finalText=event.payload.text;
     if(armed){if(!streamed.trim())yield* said(splitter.push(finalText));yield* said(splitter.flush());}
     streamed='';continue;
    }
    if(mine&&event.type==='message.delta'&&typeof event.payload.text==='string'){
     if(armed){streamed+=event.payload.text;yield* said(splitter.push(event.payload.text));}
     continue;
    }
    if(event.type==='tool.start'){yield {type:'status',text:toolStatus(event,!mine)};continue;}
    if(mine&&event.type==='run.started'){yield {type:'status',text:'작업을 시작했습니다'};continue;}
    if(mine&&event.type==='run.finished'){
     state=String(event.payload.state??'unknown');
     if(armed)yield* said(splitter.flush());
     if(state!=='succeeded'&&!finalText){
      const reason=typeof event.payload.errorMessage==='string'?event.payload.errorMessage:'';
      finalText=(state==='cancelled'?'작업이 취소되었습니다.':'작업이 실패했습니다.')+(reason?' '+reason.slice(0,200):'');
      yield* said([state==='cancelled'?'작업이 취소되었습니다.':'작업이 실패했습니다.']);
     }
     finished=true;continue;
    }
    continue;
   }
   if(finished&&!speech.length)break;
   if(signal.aborted){
    if(options.signal?.aborted)return;
    yield {type:'final',state:'timeout',text:finalText};return;
   }
   await new Promise<void>(resolve=>{wake=resolve;});
  }
  yield {type:'final',state,text:finalText};
 }finally{
  unsubscribe();controller.abort();signal.removeEventListener('abort',poke);
 }
}

// ---- The service ----

export interface VoiceLiveOptions {
 voice:NativeVoice;
 store:Store;
 /** <privateDir>/model-providers, to tell "only a subscription login" apart from "nothing connected". */
 privateRoot?:string;
 fetch?:typeof fetch;
 openaiBase?:string;geminiBase?:string;
 path?:string;platform?:NodeJS.Platform;
 limiter?:MintLimiter;
 now?:()=>number;
}

const sensitivity={
 low:{openai:0.7,silenceMs:800,gemini:'LOW'},
 medium:{openai:0.5,silenceMs:600,gemini:'HIGH'},
 high:{openai:0.35,silenceMs:500,gemini:'HIGH'},
} as const;

export class VoiceLive {
 private readonly fetcher:typeof fetch;
 readonly limiter:MintLimiter;
 private readonly turns=new MintLimiter(30,600);
 constructor(readonly options:VoiceLiveOptions){this.fetcher=options.fetch??fetch;this.limiter=options.limiter??new MintLimiter(6,60,options.now);}
 private get openaiBase(){return (this.options.openaiBase??'https://api.openai.com').replace(/\/+$/,'');}
 private get geminiBase(){return (this.options.geminiBase??'https://generativelanguage.googleapis.com').replace(/\/+$/,'');}
 private get path(){return this.options.path??this.options.voice.options.path??defaultPath();}
 private get platform(){return this.options.platform??this.options.voice.options.platform??process.platform;}
 private now(){return (this.options.now??Date.now)();}

 settings(){return readLiveSettings(this.options.store);}
 update(patch:unknown){return writeLiveSettings(this.options.store,patch);}

 private async which(name:string):Promise<string|null>{
  for(const directory of this.path.split(delimiter).filter(Boolean)){
   const file=join(directory,name);
   try{await access(file,constants.X_OK);if((await stat(file)).isFile())return file;}catch{/* next */}
  }
  return null;
 }
 private localEngine(){return detectLocalTts(this.platform,name=>this.which(name));}
 private async macos(){return !!await this.localEngine();}

 /** Which speech backend the pipeline uses now (or null). */
 async ttsBackend():Promise<'openai'|'gemini'|'macos'|null>{
  const choice=(await this.settings()).pipelineTts,keys=this.options.voice.options.keys;
  const has={openai:!!await keys.openai(),gemini:!!await keys.gemini(),macos:await this.macos()};
  if(choice!=='auto')return has[choice]?choice:null;
  return has.openai?'openai':has.gemini?'gemini':has.macos?'macos':null;
 }

 async status():Promise<VoiceLiveStatus>{
  const settings=await this.settings(),keys=this.options.voice.options.keys;
  const [openai,gemini,logins,stt,tts]=await Promise.all([keys.openai(),keys.gemini(),subscriptionLogins(this.options.privateRoot),this.options.voice.backends(),this.ttsBackend()]);
  const sttSetting=(await this.options.voice.settings()).stt;
  const sttUsable=sttSetting==='off'?[]:sttSetting==='auto'?stt:stt.filter(item=>item===sttSetting);
  const [whyOpenai,whyGemini]=await Promise.all([keys.explain?.('openai').catch(()=>undefined),keys.explain?.('gemini').catch(()=>undefined)]);
  const realtime=(key:string|undefined,login:boolean,name:string,why:string|undefined)=>key?{ok:true}:{ok:false,reason:why
   ?name+' API 키를 쓸 수 없습니다: '+why
   :login
   ?name+' 구독 로그인 연결만 있습니다. 실시간 음성(Realtime/Live)은 구독 로그인으로는 쓸 수 없고 '+name+' API 키 연결이 필요합니다.'
   :name+' API 키 연결이 없습니다. 모델 연결에서 API 키 연결을 추가하세요(구독 로그인은 사용할 수 없음).'};
  return {
   settings,
   engines:{
    'realtime-openai':realtime(openai,logins.openai,'OpenAI',whyOpenai),
    'realtime-gemini':realtime(gemini,logins.gemini,'Gemini',whyGemini),
    pipeline:sttUsable.length&&tts?{ok:true}:{ok:false,reason:!sttUsable.length?'음성 인식(받아쓰기) 백엔드가 없습니다: OpenAI·Gemini API 키 연결 또는 로컬 whisper가 필요하고, voice.stt가 꺼져 있지 않아야 합니다.'+(whyGemini?' Gemini: '+whyGemini:'')+(whyOpenai?' OpenAI: '+whyOpenai:''):'음성 합성 백엔드가 없습니다: OpenAI·Gemini API 키 연결 또는 macOS say가 필요합니다.'},
   },
   pipeline:{stt:sttUsable,tts},
   voices:{openai:[...openAiRealtimeVoices],gemini:[...geminiLiveVoices],pipeline:[...new Set([...openAiRealtimeVoices,...openAiVoices])]},
   mintsLeft:this.limiter.left(),
  };
 }

 /** A short-lived credential for a realtime engine. The API key never leaves this process. */
 async mint(engine:Exclude<VoiceLiveEngine,'pipeline'>):Promise<VoiceLiveToken>{
  const keys=this.options.voice.options.keys,key=engine==='realtime-openai'?await keys.openai():await keys.gemini();
  if(!key){
   const status=await this.status();
   throw new AppError('voice_live_unavailable',status.engines[engine].reason??'API 키 연결이 필요합니다.',409);
  }
  this.limiter.take();
  return engine==='realtime-openai'?this.mintOpenAi(key):this.mintGemini(key);
 }
 private failure(provider:string,status:number):AppError{
  const why=status===401?'API 키가 거부되었습니다':status===403||status===404?'이 API 키로는 실시간 음성 모델을 쓸 수 없습니다(모델 접근 권한 확인)':status===429?'제공자의 사용 한도에 걸렸습니다':'제공자가 요청을 처리하지 못했습니다';
  return new AppError('voice_live_upstream',provider+' 실시간 연결 준비 실패: '+why+' (HTTP '+status+').',502);
 }
 private async mintOpenAi(key:string):Promise<VoiceLiveToken>{
  const settings=await this.settings(),tune=sensitivity[settings.vadSensitivity];
  const voice=(openAiRealtimeVoices as readonly string[]).includes(settings.openaiVoice)?settings.openaiVoice:'marin';
  let last=0;
  // gpt-transcribe is the current transcription model; an account without it falls back to the older one.
  for(const transcriber of ['gpt-transcribe','gpt-4o-mini-transcribe']){
   const session={
    type:'realtime',model:settings.openaiModel,instructions:voiceLiveInstructions,
    audio:{
     input:{
      transcription:{model:transcriber,...settings.language?{language:settings.language.slice(0,2)}:{}},
      noise_reduction:{type:'near_field'},
      turn_detection:{type:'server_vad',threshold:tune.openai,silence_duration_ms:tune.silenceMs,prefix_padding_ms:300,create_response:true,interrupt_response:true},
     },
     output:{voice},
    },
    tools:voiceLiveTools.map(tool=>({type:'function',name:tool.name,description:tool.description,parameters:tool.parameters})),
    tool_choice:'auto',
   };
   const response=await this.fetcher(this.openaiBase+'/v1/realtime/client_secrets',{method:'POST',redirect:'error',signal:AbortSignal.timeout(20_000),
    headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({expires_after:{anchor:'created_at',seconds:60},session})});
   if(response.ok){
    const body=z.object({value:z.string().min(1),expires_at:z.number()}).loose().parse(await response.json());
    return {engine:'realtime-openai',clientSecret:body.value,expiresAt:new Date(body.expires_at*1000).toISOString(),model:settings.openaiModel,voice,callsUrl:this.openaiBase+'/v1/realtime/calls'};
   }
   last=response.status;await response.body?.cancel().catch(()=>undefined);
   if(response.status!==400)break;
  }
  throw this.failure('OpenAI',last);
 }
 /** The Live API setup the token locks and the browser sends first. */
 async geminiSetup(modelName?:string){
  const settings=await this.settings(),tune=sensitivity[settings.vadSensitivity];
  const chosen=modelName??settings.geminiModel;
  const voice=(geminiLiveVoices as readonly string[]).includes(settings.geminiVoice)?settings.geminiVoice:'Kore';
  const upper=(schema:unknown):unknown=>{
   if(Array.isArray(schema))return schema.map(upper);
   if(!schema||typeof schema!=='object')return schema;
   return Object.fromEntries(Object.entries(schema).map(([name,value])=>[name,name==='type'&&typeof value==='string'?value.toUpperCase():upper(value)]));
  };
  const setup={
   model:'models/'+chosen.replace(/^models\//,''),
   generationConfig:{responseModalities:['AUDIO'],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:voice}}}},
   systemInstruction:{parts:[{text:voiceLiveInstructions}]},
   tools:[{functionDeclarations:voiceLiveTools.map(tool=>({name:tool.name,description:tool.description,...Object.keys(tool.parameters.properties).length?{parameters:upper(tool.parameters)}:{}}))}],
   inputAudioTranscription:{},outputAudioTranscription:{},
   realtimeInputConfig:{automaticActivityDetection:{startOfSpeechSensitivity:'START_SENSITIVITY_'+tune.gemini,endOfSpeechSensitivity:'END_SENSITIVITY_'+tune.gemini,silenceDurationMs:tune.silenceMs,prefixPaddingMs:300}},
  };
  return {setup,voice,model:chosen};
 }
 /**
  * The Live model to lock into the token: the chosen one when the account's model list serves it for bidiGenerateContent, else the first
  * documented Live model it does serve (names change between previews). GET /v1beta/models/{name}: https://ai.google.dev/api/models#method:-models.get
  * A list that cannot be read keeps the chosen model; the WebSocket then reports an unknown model itself.
  */
 private async liveModel(key:string):Promise<string|undefined>{
  const chosen=(await this.settings()).geminiModel;
  for(const name of [...new Set([chosen,...geminiLiveFallbackModels])]){
   try{
    const response=await this.fetcher(this.geminiBase+'/v1beta/models/'+encodeURIComponent(name.replace(/^models\//,'')),{redirect:'error',signal:AbortSignal.timeout(8_000),headers:{'x-goog-api-key':key}});
    if(!response.ok){await response.body?.cancel().catch(()=>undefined);if(response.status===404)continue;return undefined;}
    const body=await response.json().catch(()=>({})) as {supportedGenerationMethods?:unknown};
    if(!Array.isArray(body.supportedGenerationMethods)||body.supportedGenerationMethods.includes('bidiGenerateContent'))return name;
   }catch{return undefined;}
  }
  return undefined;
 }
 private async mintGemini(key:string):Promise<VoiceLiveToken>{
  const {setup,voice,model}=await this.geminiSetup(await this.liveModel(key)),now=this.now();
  const expireTime=new Date(now+30*60_000).toISOString(),newSessionExpireTime=new Date(now+60_000).toISOString();
  const response=await this.fetcher(this.geminiBase+'/v1alpha/auth_tokens',{method:'POST',redirect:'error',signal:AbortSignal.timeout(20_000),
   headers:{'x-goog-api-key':key,'content-type':'application/json'},body:JSON.stringify({uses:1,expireTime,newSessionExpireTime,bidiGenerateContentSetup:setup})});
  if(!response.ok){const status=response.status;await response.body?.cancel().catch(()=>undefined);throw this.failure('Gemini',status);}
  const body=z.object({name:z.string().regex(/^auth_tokens\/[\w.-]+$/)}).loose().parse(await response.json());
  const ws=this.geminiBase.replace(/^http/,'ws')+'/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained';
  return {engine:'realtime-gemini',token:body.name,expiresAt:expireTime,newSessionExpiresAt:newSessionExpireTime,model,voice,wsUrl:ws,setup};
 }

 /** One spoken turn may start a run: a bounded rate, separate from the credential mints. */
 takeTurn(){this.turns.take();}

 /** Transcribes one utterance with the voice.stt backend; audio that is not audio is refused. */
 async transcribe(data:Buffer,mimeType:string,signal?:AbortSignal):Promise<string>{
  const kind=sniffAudio(data,'utterance');
  if(!kind)throw new AppError('invalid_input','소리 파일 형식을 알 수 없습니다(WAV·WebM·Ogg·MP3·M4A).',422);
  const result=await this.options.voice.transcribe({data,name:'utterance.'+kind.extension,mimeType:kind.mimeType||mimeType,seconds:kind.seconds},signal);
  if(!result.ok)throw new AppError(result.code==='no_backend'||result.code==='off'?'voice_unavailable':'voice_failed',result.message,422);
  return result.text;
 }

 /** One sentence as audio with the pipeline backend. `auto` gives what a browser plays (MP3 or WAV). */
 async clip(text:string,{format='auto',sampleRate=24000,signal}:{format?:ClipFormat;sampleRate?:LiveSampleRate;signal?:AbortSignal}={}):Promise<Clip>{
  const backend=await this.ttsBackend();
  if(!backend)throw new AppError('voice_unavailable','음성 합성 백엔드가 없습니다.',409);
  const settings=await this.settings(),name=settings.pipelineVoice||(await this.options.voice.settings()).voice;
  const timeout=AbortSignal.any([...signal?[signal]:[],AbortSignal.timeout(60_000)]);
  let pcm:{pcm:Buffer;sampleRate:number};
  if(backend==='openai'){
   const key=await this.options.voice.options.keys.openai();if(!key)throw new Error('API 키 없음');
   const voices=new Set<string>([...openAiRealtimeVoices,...openAiVoices]),voice=voices.has(name.toLowerCase())?name.toLowerCase():'alloy';
   const compressed=format==='auto';
   let last='';
   for(const model of ['gpt-4o-mini-tts','tts-1']){
    const response=await this.fetcher(this.openaiBase+'/v1/audio/speech',{method:'POST',redirect:'error',signal:timeout,headers:{authorization:'Bearer '+key,'content-type':'application/json'},
     body:JSON.stringify({model,voice,input:text,response_format:compressed?'mp3':'pcm'})});
    if(response.ok){
     const data=Buffer.from(await response.arrayBuffer());
     if(!data.byteLength)throw new Error('빈 음성');
     if(compressed)return {data,mimeType:'audio/mpeg',backend};
     pcm={pcm:data,sampleRate:24000};
     return this.shape(pcm,format,sampleRate,backend);
    }
    last='HTTP '+response.status;await response.body?.cancel().catch(()=>undefined);
    if(![400,403,404].includes(response.status))break;
   }
   throw new Error(last);
  }
  if(backend==='gemini'){
   const key=await this.options.voice.options.keys.gemini();if(!key)throw new Error('API 키 없음');
   const voice=(geminiLiveVoices as readonly string[]).includes(name)?name:'Kore';
   const response=await this.fetcher(this.geminiBase+'/v1beta/models/gemini-2.5-flash-preview-tts:generateContent',{method:'POST',redirect:'error',signal:timeout,headers:{'x-goog-api-key':key,'content-type':'application/json'},
    body:JSON.stringify({contents:[{parts:[{text}]}],generationConfig:{responseModalities:['AUDIO'],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:voice}}}}})});
   if(!response.ok){await response.body?.cancel().catch(()=>undefined);throw new Error('HTTP '+response.status);}
   const body=z.object({candidates:z.array(z.object({content:z.object({parts:z.array(z.object({inlineData:z.object({data:z.string(),mimeType:z.string().optional()}).loose().optional()}).loose())}).loose()}).loose()).min(1)}).parse(await response.json());
   const part=body.candidates[0]!.content.parts.find(item=>item.inlineData)?.inlineData;
   if(!part)throw new Error('음성이 없는 응답');
   const rate=Number(/rate=(\d+)/.exec(part.mimeType??'')?.[1]??24000);
   pcm={pcm:Buffer.from(part.data,'base64'),sampleRate:rate};
   return this.shape(pcm,format,sampleRate,backend);
  }
  const engine=await this.localEngine();
  if(!engine)throw new Error('시스템 음성 없음 (macOS say/afconvert 또는 Linux espeak-ng/piper)');
  const directory=join(tmpdir(),'agentos-live-tts-'+randomUUID());
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
   const source=join(directory,'in.txt'),aiff=join(directory,'out.aiff'),wav=join(directory,'out.wav');
   await writeFile(source,text,{mode:0o600});
   if(engine.kind!=='macos'){
    // Linux: piper / espeak-ng write a WAV; its rate is whatever the engine uses and shape() resamples it.
    await linuxSynthesizeWav(engine,text,source,wav,{voice:name,path:this.path,cwd:directory,timeoutMs:60_000,openAiVoices});
    pcm=pcmFromWav(await readFile(wav));
    return this.shape(pcm,format,sampleRate,'macos');
   }
   const {say,convert}=engine;
   const named=name&&!/^[a-z]+$/.test(name)?['-v',name]:[];
   await run(say,[...named,'-o',aiff,'-f',source],{path:this.path,cwd:directory,timeoutMs:60_000});
   await run(convert,['-f','WAVE','-d','LEI16@'+(format==='auto'?24000:sampleRate),aiff,wav],{path:this.path,cwd:directory,timeoutMs:60_000});
   pcm=pcmFromWav(await readFile(wav));
  }finally{await rm(directory,{recursive:true,force:true});}
  return this.shape(pcm,format,sampleRate,'macos');
 }
 private shape(source:{pcm:Buffer;sampleRate:number},format:ClipFormat,sampleRate:number,backend:string):Clip{
  if(format==='pcm16')return {data:resamplePcm16(source.pcm,source.sampleRate,sampleRate),mimeType:'audio/L16;rate='+sampleRate,backend,sampleRate};
  const rate=format==='wav'?sampleRate:source.sampleRate;
  return {data:wavFromPcm16(resamplePcm16(source.pcm,source.sampleRate,rate),rate),mimeType:'audio/wav',backend,sampleRate:rate};
 }
}

/** The message a spoken request reaches the agent with (recorded in the chat like a typed one). */
export function liveMessage(text:string,source:'pipeline'|'ask_agent',context?:string):string{
 const said=text.trim();
 if(source==='pipeline')return '🎙️ '+said;
 return '🎙️ 라이브 음성 요청: '+said+(context?.trim()?'\n\n(이번 요청 전 음성 대화)\n'+context.trim():'');
}
