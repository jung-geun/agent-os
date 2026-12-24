import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {access,constants,mkdir,readFile,readdir,rename,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {resolveSecret} from './secret-ref.ts';
import {detectLocalTts,linuxSynthesizeWav,linuxTtsInstallHint,opusArgs,runTool,type LocalTtsEngine} from './native-voice-local.ts';

/*
 * Voice for the native agent: speech-to-text for audio messages (Discord voice messages, web recordings, audio files) and
 * text-to-speech for answers, per conversation.
 *
 * Speech-to-text backends, in order of availability: OpenAI transcription (an OpenAI API-key connection), Gemini audio understanding
 * (a Gemini API-key connection), a local whisper CLI found on PATH. Subscription OAuth/token credentials are never used: only an
 * inline API key of a connection counts. Without a backend the sender is told so.
 *
 * Text-to-speech: OpenAI speech (API key) or the macOS `say` + `afconvert` (m4a). It never blocks the text answer; failures are a note.
 */

/** What an audio message may be: the stored attachment cap is 20 MB (nativeAttachmentLimits.fileBytes), and 10 minutes. */
export const audioLimits={bytes:20*1024*1024,seconds:600} as const;
export const ttsLimits={chars:4000} as const;

export interface AudioKind {mimeType:string;extension:string;seconds?:number|undefined}
const text=(data:Uint8Array,start:number,end:number)=>String.fromCharCode(...data.subarray(start,end));
const u32=(data:Uint8Array,at:number)=>((data[at]??0)*2**24)+((data[at+1]??0)<<16)+((data[at+2]??0)<<8)+(data[at+3]??0);

/** Ogg pages: the last granule position over the opus rate (48 kHz) or the vorbis rate in its header. */
function oggSeconds(data:Uint8Array):number|undefined{
 let rate=48000;
 if(text(data,28,36)==='OpusHead')rate=48000;
 else if(data[28]===1&&text(data,29,35)==='vorbis'&&data.byteLength>44)rate=u32(new Uint8Array([data[39]!,data[38]!,data[37]!,data[36]!]),0)||44100;
 const buffer=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
 const at=buffer.lastIndexOf('OggS');
 if(at<0||at+14>data.byteLength)return undefined;
 const granule=Number(buffer.readBigUInt64LE(at+6));
 return granule>0&&granule<Number.MAX_SAFE_INTEGER?Math.round(granule/rate):undefined;
}
function wavSeconds(data:Uint8Array):number|undefined{
 const buffer=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
 const fmt=buffer.indexOf('fmt '),body=buffer.indexOf('data');
 if(fmt<0||body<0||fmt+16>buffer.length)return undefined;
 const byteRate=buffer.readUInt32LE(fmt+16);
 return byteRate>0?Math.round(Math.min(buffer.length-body-8,buffer.readUInt32LE(body+4)||buffer.length)/byteRate):undefined;
}
function mp3Seconds(data:Uint8Array):number|undefined{
 let at=0;
 if(text(data,0,3)==='ID3')at=10+(((data[6]??0)&0x7f)<<21|((data[7]??0)&0x7f)<<14|((data[8]??0)&0x7f)<<7|((data[9]??0)&0x7f));
 for(let end=Math.min(data.byteLength-4,at+4096);at<end;at++){
  if(data[at]===0xff&&((data[at+1]??0)&0xe0)===0xe0){
   const version=((data[at+1]!>>3)&3),layer=((data[at+1]!>>1)&3),index=(data[at+2]!>>4)&15;
   if(version===1||layer!==1||index===0||index===15)continue;
   const kbps=(version===3?[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]:[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[index]!;
   return Math.round((data.byteLength-at)*8/(kbps*1000));
  }
 }
 return undefined;
}
function m4aSeconds(data:Uint8Array):number|undefined{
 const buffer=Buffer.from(data.buffer,data.byteOffset,data.byteLength),at=buffer.indexOf('mvhd');
 if(at<0||at+24>buffer.length)return undefined;
 const version=buffer[at+4]!;
 const scale=buffer.readUInt32BE(at+(version===1?20:16)),length=version===1?Number(buffer.readBigUInt64BE(at+24)):buffer.readUInt32BE(at+20);
 return scale>0&&length>0?Math.round(length/scale):undefined;
}
/** A web recording (MediaRecorder) has no duration element, so the clusters' timecodes are read. */
function webmSeconds(data:Uint8Array):number|undefined{
 const id=(at:number)=>{const first=data[at]??0;const length=first>=0x80?1:first>=0x40?2:first>=0x20?3:first>=0x10?4:0;return length?{value:u8(at,length),length}:null;};
 const u8=(at:number,length:number)=>{let value=0;for(let index=0;index<length;index++)value=value*256+(data[at+index]??0);return value;};
 const size=(at:number)=>{const first=data[at]??0;let length=1;while(length<=8&&!(first&(0x100>>length)))length++;if(length>8)return null;let value=first&((0x100>>length)-1);let unknown=value===(0x100>>length)-1;for(let index=1;index<length;index++){const byte=data[at+index]??0;value=value*256+byte;if(byte!==0xff)unknown=false;}return {value:unknown?-1:value,length};};
 let at=0,cluster=0,last=0,scale=1_000_000,guard=0;
 while(at<data.byteLength-2&&guard++<200000){
  const name=id(at);if(!name)return undefined;
  const length=size(at+name.length);if(!length)return undefined;
  const body=at+name.length+length.length;
  if(name.value===0x18538067||name.value===0x1f43b675||name.value===0xa0||name.value===0x1549a966||name.value===0x1654ae6b){at=body;continue;}
  if(length.value<0)return undefined;
  if(name.value===0x2ad7b1)scale=u8(body,length.value);
  else if(name.value===0xe7)cluster=u8(body,length.value);
  else if(name.value===0xa3||name.value===0xa1){
   const track=size(body);if(track){const rel=((data[body+track.length]??0)<<8)|(data[body+track.length+1]??0);last=Math.max(last,cluster+(rel>=0x8000?rel-0x10000:rel));}
  }else if(name.value===0x4489){// Duration (float), when a muxer wrote one.
   const view=Buffer.from(data.buffer,data.byteOffset+body,length.value);const value=length.value===8?view.readDoubleBE(0):length.value===4?view.readFloatBE(0):0;if(value>0)return Math.round(value*scale/1e9);
  }
  at=body+length.value;
 }
 return last>0?Math.round(last*scale/1e9):undefined;
}

/**
 * The audio type from the first bytes (a name or a claimed type never decides): Ogg (Discord voice messages), MP3, M4A/MP4 audio, WAV,
 * WebM/Matroska and FLAC. `seconds` is read from the container when it can be.
 */
export function sniffAudio(data:Uint8Array,name=''):AudioKind|null{
 const starts=(...bytes:number[])=>bytes.every((byte,index)=>data[index]===byte);
 const extension=/\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase()??'';
 if(text(data,0,4)==='OggS')return {mimeType:'audio/ogg',extension:'ogg',seconds:oggSeconds(data)};
 if(text(data,0,4)==='RIFF'&&text(data,8,12)==='WAVE')return {mimeType:'audio/wav',extension:'wav',seconds:wavSeconds(data)};
 if(text(data,0,4)==='fLaC')return {mimeType:'audio/flac',extension:'flac'};
 if(starts(0x1a,0x45,0xdf,0xa3))return {mimeType:'audio/webm',extension:'webm',seconds:webmSeconds(data)};
 if(text(data,4,8)==='ftyp'){
  // MP4 containers are also video; only audio brands or an audio extension count.
  const brand=text(data,8,12);
  if(['M4A ','M4B ','M4P '].includes(brand)||['m4a','aac','mp4'].includes(extension)&&['isom','mp42','mp41','iso2','dash'].includes(brand))return {mimeType:'audio/mp4',extension:'m4a',seconds:m4aSeconds(data)};
  return null;
 }
 if(text(data,0,3)==='ID3'||starts(0xff)&&((data[1]??0)&0xe0)===0xe0&&((data[1]??0)>>1&3)!==0)return {mimeType:'audio/mpeg',extension:'mp3',seconds:mp3Seconds(data)};
 return null;
}

export const voiceSttChoices=['auto','off','openai','gemini','local'] as const;
export const voiceTtsChoices=['off','openai','macos'] as const;
export const VoiceSettings=z.object({
 stt:z.enum(voiceSttChoices).default('auto'),
 tts:z.enum(voiceTtsChoices).default('off'),
 /** An OpenAI voice (alloy, nova …) or a macOS voice (Yuna …); empty means the backend's default. */
 voice:z.string().trim().max(60).regex(/^[\p{L}\p{N} ._()-]*$/u).default(''),
}).strict();
export type VoiceSettings=z.infer<typeof VoiceSettings>;
export const openAiVoices=['alloy','ash','ballad','coral','echo','fable','nova','onyx','sage','shimmer','verse'] as const;
const settingsKey='native-voice-settings';

type SettingsStore=VoiceOptions['store'];
export async function readVoiceSettings(store:SettingsStore):Promise<VoiceSettings>{
 const raw=await store.get(settingsKey);
 if(!raw)return VoiceSettings.parse({});
 try{return VoiceSettings.parse(JSON.parse(raw));}catch{return VoiceSettings.parse({});}
}
export async function writeVoiceSettings(store:SettingsStore,patch:unknown):Promise<VoiceSettings>{
 const parsed=z.object({stt:z.enum(voiceSttChoices),tts:z.enum(voiceTtsChoices),voice:VoiceSettings.shape.voice}).partial().strict().safeParse(patch);
 if(!parsed.success)throw new AppError('invalid_input','음성 설정은 stt('+voiceSttChoices.join('|')+'), tts('+voiceTtsChoices.join('|')+'), voice(음성 이름) 중에서 정합니다.',422);
 const next=VoiceSettings.parse({...await readVoiceSettings(store),...parsed.data});
 await store.set(settingsKey,JSON.stringify(next));
 return next;
}

/** Rows for the agentos_settings catalogue (spread into its list): the non-secret voice choices. */
export function voiceSettingRows(store:SettingsStore){
 const pick=(choices:readonly string[],what:string)=>(input:unknown)=>{const value=typeof input==='string'?input.trim().toLowerCase():input;if(typeof value!=='string'||!choices.includes(value))throw new AppError('invalid_input',what+'는 '+choices.join(', ')+' 중 하나여야 합니다.',422);return value;};
 return [
  {key:'voice.stt',group:'음성',description:'음성 메시지 인식(받아쓰기) 백엔드. auto는 OpenAI → Gemini → 로컬 whisper 순으로 쓸 수 있는 것을 씁니다(API 키 연결만, 구독 로그인은 쓰지 않음).',values:voiceSttChoices.join(' | '),who:'manager' as const,
   read:async()=>(await readVoiceSettings(store)).stt,parse:pick(voiceSttChoices,'음성 인식'),write:async(value:unknown)=>{await writeVoiceSettings(store,{stt:value});}},
  {key:'voice.tts',group:'음성',description:'음성 답변 백엔드. 대화별로 켜야(웹 토글, Discord /voice on) 실제로 음성이 만들어집니다. openai는 API 키 연결이 필요하고 없으면 macOS say로 대신합니다.',values:voiceTtsChoices.join(' | '),who:'manager' as const,
   read:async()=>(await readVoiceSettings(store)).tts,parse:pick(voiceTtsChoices,'음성 답변'),write:async(value:unknown)=>{await writeVoiceSettings(store,{tts:value});}},
  {key:'voice.name',group:'음성',description:'음성 답변의 목소리 이름. OpenAI 음성(alloy, nova, shimmer …) 또는 macOS 음성(Yuna, Samantha …). 비우면 기본.',values:'문자열(최대 60자), 빈 문자열 = 기본',who:'manager' as const,
   read:async()=>(await readVoiceSettings(store)).voice,parse:(input:unknown)=>{if(typeof input!=='string')throw new AppError('invalid_input','목소리 이름은 문자열이어야 합니다.',422);return input.trim();},write:async(value:unknown)=>{await writeVoiceSettings(store,{voice:value});}},
 ];
}

export type Transcription={ok:true;text:string;backend:string;seconds?:number|undefined}|{ok:false;code:'off'|'no_backend'|'failed'|'too_long'|'too_large';message:string};
export interface AudioInput {data:Uint8Array;name:string;mimeType:string;seconds?:number|undefined}

export interface VoiceKeys {openai():Promise<string|undefined>;gemini():Promise<string|undefined>;/** Why a provider has no usable API key (a disconnected connection, an unreadable SecretRef …); undefined when there is none to name. */explain?(kind:'openai'|'gemini'):Promise<string|undefined>}
export interface VoiceOptions {
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 /** Where audio answers are kept. */
 root:string;
 keys:VoiceKeys;
 fetch?:typeof fetch;
 /** Base URLs of the APIs (tests point them at a local server). */
 openaiBase?:string;geminiBase?:string;
 /** The directories searched for local tools (default: PATH plus the usual Homebrew ones). */
 path?:string;
 platform?:NodeJS.Platform;
 onError?:(error:unknown)=>void;
}

/**
 * The API keys of model connections: only inline `api_key` credentials or API-key environment values of a configured connection.
 * OAuth and subscription tokens (Claude, ChatGPT/Codex, Gemini CLI) are never read for voice. `legacy` is the older settings-store key.
 * A value that is a SecretRef (env:/file:/keychain:/op://, secret-ref.ts) is resolved here, so the reference text is never sent as a key;
 * a connection whose key cannot be read is skipped and named by `explain` (why a provider has no usable key).
 */
export const voiceKeyProviders={openai:['openai'],gemini:['google','gemini']} as const;
export function connectionKeys(privateRoot:string,legacy?:()=>Promise<string|undefined>,resolve:(value:string)=>Promise<string>=resolveSecret):VoiceKeys{
 const variables={openai:['OPENAI_API_KEY'],gemini:['GEMINI_API_KEY','GOOGLE_API_KEY']} as const;
 const Row=z.object({id:z.string().optional(),providerId:z.string(),status:z.string(),methodId:z.string().optional(),label:z.string().optional(),environment:z.record(z.string(),z.string()).default({}),
  config:z.object({models:z.object({providers:z.record(z.string(),z.object({apiKey:z.unknown().optional()}).loose()).optional()}).loose().optional()}).loose().optional(),
  profiles:z.array(z.object({credential:z.object({type:z.string(),key:z.string().optional()}).loose()}).loose()).default([])}).loose();
 const scan=async(kind:'openai'|'gemini'):Promise<{key?:string;problems:string[]}>=>{
  const problems:string[]=[];
  let names:string[]=[];
  try{names=await readdir(privateRoot);}catch{return {problems};}
  for(const name of names.sort()){
   let row:z.infer<typeof Row>;
   try{row=Row.parse(JSON.parse(await readFile(join(privateRoot,name,'connection.json'),'utf8')));}catch{continue;/* not a connection directory */}
   if(!(voiceKeyProviders[kind] as readonly string[]).includes(row.providerId))continue;
   const who=(row.label?row.label+' ':'')+'('+(row.id??name).slice(0,8)+'…, '+row.providerId+(row.methodId?'/'+row.methodId:'')+')';
   if(row.status!=='configured'){problems.push(who+' 연결이 '+row.status+' 상태입니다. 모델 연결에서 다시 연결하세요.');continue;}
   const candidates=[
    ...row.profiles.filter(profile=>profile.credential.type==='api_key'&&profile.credential.key?.trim()).map(profile=>profile.credential.key!.trim()),
    ...variables[kind].map(variable=>row.environment[variable]?.trim()).filter((value):value is string=>!!value),
    ...(typeof row.config?.models?.providers?.[row.providerId]?.apiKey==='string'?[(row.config.models.providers[row.providerId]!.apiKey as string).trim()]:[]),
   ].filter(Boolean);
   if(!candidates.length){problems.push(who+' 연결에 API 키가 저장되어 있지 않습니다'+(row.profiles.some(profile=>profile.credential.type!=='api_key')?' (구독/OAuth 로그인은 음성에 쓸 수 없음)':'')+'.');continue;}
   for(const candidate of candidates){
    try{const value=(await resolve(candidate)).trim();if(value)return {key:value,problems};problems.push(who+' API 키가 비어 있습니다.');}
    catch(error){problems.push(who+' API 키 참조를 읽지 못했습니다: '+(error instanceof Error?error.message:'알 수 없는 오류').slice(0,120));}
   }
  }
  return {problems};
 };
 return {
  openai:async()=>(await scan('openai')).key??await legacy?.().catch(()=>undefined),
  gemini:async()=>(await scan('gemini')).key,
  explain:async kind=>{const found=await scan(kind);return found.key?undefined:found.problems.length?found.problems.join(' '):undefined;},
 };
}

/**
 * The OpenAI connections with an API key of their own, for a feature the owner points at one of them (voice calls). Unlike
 * connectionKeys nothing is picked automatically and the older settings-store key is not used: `key` reads exactly the connection named.
 */
export function openAiApiConnections(privateRoot:string,resolve:(value:string)=>Promise<string>=resolveSecret){
 const Row=z.object({id:z.string(),providerId:z.string(),status:z.string(),label:z.string().optional(),environment:z.record(z.string(),z.string()).default({}),
  profiles:z.array(z.object({credential:z.object({type:z.string(),key:z.string().optional()}).loose()}).loose()).default([])}).loose();
 const rows=async()=>{
  const found:{id:string;label:string;values:string[]}[]=[];
  for(const name of (await readdir(privateRoot).catch(()=>[] as string[])).sort()){
   try{
    const row=Row.parse(JSON.parse(await readFile(join(privateRoot,name,'connection.json'),'utf8')));
    if(!(voiceKeyProviders.openai as readonly string[]).includes(row.providerId)||row.status!=='configured')continue;
    const values=[...row.profiles.filter(profile=>profile.credential.type==='api_key').map(profile=>profile.credential.key?.trim()),row.environment.OPENAI_API_KEY?.trim()].filter((value):value is string=>!!value);
    if(values.length)found.push({id:row.id,label:(row.label?.trim()||'OpenAI API')+' · '+row.id.slice(0,8),values});
   }catch{/* not a connection directory */}
  }
  return found;
 };
 return {
  list:async()=>(await rows()).map(({id,label})=>({id,label:label.slice(0,200)})),
  key:async(id:string)=>{
   for(const value of (await rows()).find(row=>row.id===id)?.values??[]){try{const key=(await resolve(value)).trim();if(key)return key;}catch{/* an unreadable reference: the call says it has no key */}}
   return undefined;
  },
 };
}

const run=(file:string,args:string[],options:{path:string;timeoutMs:number;cwd?:string})=>new Promise<{stdout:string}>((resolve,reject)=>{
 execFile(file,args,{env:{PATH:options.path,HOME:homedir(),LANG:'en_US.UTF-8'},timeout:options.timeoutMs,maxBuffer:4*1024*1024,...options.cwd?{cwd:options.cwd}:{}},(error,stdout)=>error?reject(error):resolve({stdout}));
});
const defaultPath=()=>[process.env.PATH??'','/opt/homebrew/bin','/usr/local/bin','/usr/bin'].filter(Boolean).join(delimiter);

/** Text for speaking: no code blocks, tables or markup, at most ttsLimits.chars characters (cut at a sentence). */
export function speechText(markdown:string):string{
 let value=markdown.replace(/```[\s\S]*?(```|$)/g,'\n').replace(/~~~[\s\S]*?(~~~|$)/g,'\n');
 value=value.split('\n').filter(line=>!/^\s*\|.*\|\s*$/.test(line)&&!/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)).join('\n');
 value=value.replace(/!\[[^\]]*\]\([^)]*\)/g,'').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/`([^`]*)`/g,'$1')
  .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm,'').replace(/^[ \t]*>[ \t]?/gm,'').replace(/^[ \t]*[-*+][ \t]+/gm,'').replace(/\*\*|__|~~/g,'').replace(/(^|[\s(])\*([^*\n]+)\*/g,'$1$2')
  .replace(/<[^>\n]+>/g,'').replace(/[ \t]+/g,' ').replace(/\n{3,}/g,'\n\n').trim();
 if(value.length<=ttsLimits.chars)return value;
 const cut=value.slice(0,ttsLimits.chars),end=Math.max(cut.lastIndexOf('. '),cut.lastIndexOf('다. '),cut.lastIndexOf('\n'),cut.lastIndexOf('? '));
 return (end>ttsLimits.chars/2?cut.slice(0,end+1):cut).trim();
}

/** The message text the agent gets for a transcribed audio message. */
export const voiceMessageText=(seconds:number|undefined,transcript:string)=>'🎤 음성 메시지'+(seconds?' ('+seconds+'초)':'')+': '+transcript.trim();

export interface SpokenAnswer {state:'ready'|'failed'|'skipped';/** The audio file name in the store. */file?:string;mimeType?:string;note?:string;backend?:string}
const SpokenRecord=z.object({state:z.enum(['ready','failed','skipped']),file:z.string().optional(),mimeType:z.string().optional(),note:z.string().optional(),backend:z.string().optional()}).strict();

export class NativeVoice {
 private readonly fetcher:typeof fetch;
 private readonly inflight=new Map<string,Promise<SpokenAnswer>>();
 private flags:Record<string,boolean>|undefined;
 constructor(readonly options:VoiceOptions){this.fetcher=options.fetch??fetch;}

 private get path(){return this.options.path??defaultPath();}
 private get platform(){return this.options.platform??process.platform;}

 settings(){return readVoiceSettings(this.options.store);}
 update(patch:Partial<VoiceSettings>){return writeVoiceSettings(this.options.store,patch);}

 /** A program on the search path, by name. */
 private async which(name:string):Promise<string|null>{
  for(const directory of this.path.split(delimiter).filter(Boolean)){
   const file=join(directory,name);
   try{await access(file,constants.X_OK);if((await stat(file)).isFile())return file;}catch{/* next */}
  }
  return null;
 }
 private async whisperCli():Promise<{kind:'python'|'cpp';file:string}|null>{
  const python=await this.which('whisper');if(python)return {kind:'python',file:python};
  for(const name of ['whisper-cli','whisper-cpp']){const file=await this.which(name);if(file)return {kind:'cpp',file};}
  return null;
 }

 /** Which speech-to-text backends could work now, in the order they are tried (for the settings view and the error message). */
 async backends():Promise<('openai'|'gemini'|'local')[]>{
  const list:('openai'|'gemini'|'local')[]=[];
  if(await this.options.keys.openai())list.push('openai');
  if(await this.options.keys.gemini())list.push('gemini');
  if(await this.whisperCli())list.push('local');
  return list;
 }
 /** What the settings view shows: the choices and what is available. */
 async status(){
  const settings=await this.settings();
  return {settings,stt:await this.backends(),tts:{openai:!!await this.options.keys.openai(),macos:!!await this.localTts()},openAiVoices};
 }

 /**
  * Turns audio into text with the first available backend (or the one the setting names). Audio over the limits and unreadable audio is
  * refused with the reason, never sent anywhere.
  */
 async transcribe(audio:AudioInput,signal?:AbortSignal):Promise<Transcription>{
  const settings=await this.settings();
  if(settings.stt==='off')return {ok:false,code:'off',message:'음성 인식이 꺼져 있습니다(voice.stt = off).'};
  if(audio.seconds!==undefined&&audio.seconds>audioLimits.seconds)return {ok:false,code:'too_long',message:'음성이 너무 깁니다. 10분 이하만 받을 수 있습니다.'};
  if(audio.data.byteLength>audioLimits.bytes)return {ok:false,code:'too_large',message:'음성 파일이 너무 큽니다. 20MB 이하만 받을 수 있습니다.'};
  const available=await this.backends();
  const order=settings.stt==='auto'?available:available.filter(item=>item===settings.stt);
  if(!order.length)return {ok:false,code:'no_backend',message:settings.stt==='auto'
   ?'음성 인식 백엔드가 설정되어 있지 않습니다. OpenAI 또는 Gemini API 키 연결(구독 로그인은 사용할 수 없음)을 추가하거나 로컬 whisper를 설치하세요.'
   :'음성 인식 백엔드 "'+settings.stt+'"를 사용할 수 없습니다. 해당 API 키 연결이나 로컬 whisper가 필요합니다.'};
  let failure='';
  for(const backend of order){
   try{
    const result=backend==='openai'?await this.openaiStt(audio,signal):backend==='gemini'?await this.geminiStt(audio,signal):await this.localStt(audio,signal);
    if(!result.trim())throw new Error('빈 결과');
    return {ok:true,text:result.trim(),backend,seconds:audio.seconds};
   }catch(error){
    if(signal?.aborted)throw error;
    failure=backend+': '+(error instanceof Error?error.message:String(error)).slice(0,200);
    this.options.onError?.(error);
   }
  }
  return {ok:false,code:'failed',message:'음성을 글자로 바꾸지 못했습니다 ('+failure+').'};
 }

 private async openaiStt(audio:AudioInput,signal?:AbortSignal){
  const key=await this.options.keys.openai();if(!key)throw new Error('API 키 없음');
  const base=(this.options.openaiBase??'https://api.openai.com').replace(/\/+$/,'');
  let last='';
  for(const model of ['gpt-4o-transcribe','whisper-1']){
   const form=new FormData();
   form.set('model',model);form.set('response_format','json');
   form.set('file',new Blob([audio.data as BlobPart],{type:audio.mimeType}),audio.name||'audio');
   const response=await this.fetcher(base+'/v1/audio/transcriptions',{method:'POST',headers:{authorization:'Bearer '+key},body:form,redirect:'error',signal:AbortSignal.any([...signal?[signal]:[],AbortSignal.timeout(120_000)])});
   if(response.ok)return z.object({text:z.string()}).parse(await response.json()).text;
   last='HTTP '+response.status;await response.body?.cancel().catch(()=>undefined);
   // Another model may be allowed on this key; anything else (rate limit, bad key, server) is not retried.
   if(![400,403,404].includes(response.status))break;
  }
  throw new Error(last);
 }
 private async geminiStt(audio:AudioInput,signal?:AbortSignal){
  const key=await this.options.keys.gemini();if(!key)throw new Error('API 키 없음');
  if(audio.data.byteLength>14*1024*1024)throw new Error('Gemini 인라인 오디오는 약 14MB까지입니다');
  const base=(this.options.geminiBase??'https://generativelanguage.googleapis.com').replace(/\/+$/,'');
  const mimeType=audio.mimeType==='audio/mpeg'?'audio/mp3':audio.mimeType;
  const response=await this.fetcher(base+'/v1beta/models/gemini-2.0-flash:generateContent',{
   method:'POST',headers:{'x-goog-api-key':key,'content-type':'application/json'},redirect:'error',signal:AbortSignal.any([...signal?[signal]:[],AbortSignal.timeout(120_000)]),
   body:JSON.stringify({contents:[{parts:[{text:'Transcribe this audio exactly as spoken, in its original language. Reply with the transcript only, no comments.'},{inline_data:{mime_type:mimeType,data:Buffer.from(audio.data).toString('base64')}}]}]}),
  });
  if(!response.ok){await response.body?.cancel().catch(()=>undefined);throw new Error('HTTP '+response.status);}
  const body=z.object({candidates:z.array(z.object({content:z.object({parts:z.array(z.object({text:z.string().optional()}).loose())}).loose()}).loose()).min(1)}).parse(await response.json());
  return body.candidates[0]!.content.parts.map(part=>part.text??'').join('');
 }
 private async localStt(audio:AudioInput,signal?:AbortSignal){
  const cli=await this.whisperCli();if(!cli)throw new Error('whisper 없음');
  const directory=join(tmpdir(),'agentos-stt-'+randomUUID());
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
   const extension=/\.([a-z0-9]{1,5})$/i.exec(audio.name)?.[1]?.toLowerCase()??'bin';
   const input=join(directory,'audio.'+extension);
   await writeFile(input,audio.data,{mode:0o600});
   if(cli.kind==='python'){
    await run(cli.file,[input,'--model','base','--output_format','txt','--output_dir',directory,'--fp16','False'],{path:this.path,timeoutMs:600_000,cwd:directory});
    return await readFile(join(directory,'audio.txt'),'utf8');
   }
   // whisper.cpp reads 16 kHz WAV only and needs a model file.
   const ffmpeg=await this.which('ffmpeg');if(!ffmpeg)throw new Error('whisper.cpp에는 ffmpeg가 필요합니다');
   const model=await this.whisperModel();if(!model)throw new Error('whisper.cpp 모델 파일(ggml-*.bin)을 찾지 못했습니다');
   const wav=join(directory,'audio.wav');
   await run(ffmpeg,['-y','-i',input,'-ar','16000','-ac','1',wav],{path:this.path,timeoutMs:120_000,cwd:directory});
   return (await run(cli.file,['-m',model,'-f',wav,'-nt'],{path:this.path,timeoutMs:600_000,cwd:directory})).stdout;
  }finally{
   signal?.throwIfAborted();
   await rm(directory,{recursive:true,force:true});
  }
 }
 private async whisperModel():Promise<string|null>{
  const places=[process.env.WHISPER_MODEL??'',join(homedir(),'.cache','whisper'),'/opt/homebrew/share/whisper-cpp','/usr/local/share/whisper-cpp',join(homedir(),'.local','share','whisper')];
  for(const place of places.filter(Boolean)){
   try{
    if((await stat(place)).isFile())return place;
    const found=(await readdir(place)).filter(name=>/^ggml-.*\.bin$/.test(name)).sort();
    if(found.length)return join(place,found.find(name=>name.includes('base'))??found[0]!);
   }catch{/* next */}
  }
  return null;
 }

 private readonly transcripts=new Map<string,Transcription>();
 /**
  * The text a message reaches the agent with when it carries audio: each voice message becomes "🎤 음성 메시지 (n초): <transcript>" after
  * the typed text. Audio that cannot be transcribed is refused (AppError) when nothing else was sent; with text it is noted in the text.
  * A transcript is kept per attachment, so a repeated request does not transcribe (and pay) again.
  */
 async withTranscripts(store:{read(id:string):Promise<{item:{id:string;name:string;mimeType:string};data:Buffer}>},items:readonly {id:string;mimeType:string}[],message:string,signal?:AbortSignal):Promise<string>{
  const audio=items.filter(item=>item.mimeType.startsWith('audio/'));
  if(!audio.length)return message;
  const parts:string[]=[],notes:string[]=[];
  for(const item of audio){
   let result=this.transcripts.get(item.id);
   if(!result){
    const {item:stored,data}=await store.read(item.id);
    result=await this.transcribe({data,name:stored.name,mimeType:stored.mimeType,seconds:sniffAudio(data,stored.name)?.seconds},signal);
    if(result.ok)this.transcripts.set(item.id,result);
   }
   if(result.ok)parts.push(voiceMessageText(result.seconds,result.text));else notes.push(result.message);
  }
  if(!parts.length&&!message.trim())throw new AppError('voice_unavailable',notes[0]??'음성 메시지를 처리하지 못했습니다.',422);
  return [message.trim(),...parts,...notes.map(note=>'(음성 메시지를 글자로 바꾸지 못했습니다: '+note+')')].filter(Boolean).join('\n\n');
 }

 // ---- Text to speech ----

 private async flagsNow(){
  if(this.flags)return this.flags;
  try{this.flags=z.record(z.string(),z.boolean()).parse(JSON.parse(await readFile(join(this.options.root,'conversations.json'),'utf8')));}catch{this.flags={};}
  return this.flags;
 }
 /** Whether answers of a conversation are spoken (a key such as `session:<id>` or `discord:<channel>`). */
 async enabled(key:string):Promise<boolean>{return (await this.flagsNow())[key]===true;}
 async setEnabled(key:string,on:boolean){
  const flags={...await this.flagsNow()};
  if(on)flags[key]=true;else delete flags[key];
  await mkdir(this.options.root,{recursive:true,mode:0o700});
  const temporary=join(this.options.root,'conversations.json.'+randomUUID()+'.tmp');
  await writeFile(temporary,JSON.stringify(flags),{mode:0o600});await rename(temporary,join(this.options.root,'conversations.json'));
  this.flags=flags;
 }
 /** Whether some speech-to-speech backend is set up, so "voice on" can say what it will use. */
 async ttsBackend():Promise<'openai'|'macos'|null>{
  const settings=await this.settings();
  if(settings.tts==='off')return null;
  const openai=!!await this.options.keys.openai();
  const macos=!!await this.localTts();
  if(settings.tts==='openai')return openai?'openai':macos?'macos':null;
  return macos?'macos':null;
 }

 /** The record of an answer's audio, or null when none was made. */
 async spoken(runId:string):Promise<SpokenAnswer|null>{
  try{return SpokenRecord.parse(JSON.parse(await readFile(join(this.options.root,'runs',z.uuid().parse(runId)+'.json'),'utf8')));}catch{return null;}
 }
 async audioFile(runId:string):Promise<{data:Buffer;mimeType:string;name:string}|null>{
  const record=await this.spoken(runId);
  if(record?.state!=='ready'||!record.file||!/^[\w.-]+$/.test(record.file))return null;
  try{return {data:await readFile(join(this.options.root,record.file)),mimeType:record.mimeType??'audio/mp4',name:record.file};}catch{return null;}
 }

 /**
  * Speaks the answer of a run once (a repeated call returns the same result). Never throws: a failure is the record's note. The
  * caller does not wait for it before showing the text answer.
  */
 speak(runId:string,answer:string):Promise<SpokenAnswer>{
  const id=z.uuid().parse(runId);
  const running=this.inflight.get(id);if(running)return running;
  const job=(async():Promise<SpokenAnswer>=>{
   const done=await this.spoken(id);if(done)return done;
   const record=await this.synthesize(id,answer).catch((error:unknown):SpokenAnswer=>{this.options.onError?.(error);return {state:'failed',note:'음성으로 바꾸지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,160)};});
   await mkdir(join(this.options.root,'runs'),{recursive:true,mode:0o700});
   await writeFile(join(this.options.root,'runs',id+'.json'),JSON.stringify(record),{mode:0o600}).catch(()=>undefined);
   return record;
  })().finally(()=>{this.inflight.delete(id);});
  this.inflight.set(id,job);
  return job;
 }
 /** Speaks a text once and keeps nothing: the audio is read back and its files are deleted (voice calls, voice-call-pipeline.ts). */
 async speakOnce(text:string):Promise<{ok:true;data:Buffer;name:string}|{ok:false;message:string}>{
  const id=randomUUID();
  try{
   const spoken=await this.speak(id,text);
   if(spoken.state!=='ready')return {ok:false,message:spoken.note??'읽을 글이 없습니다.'};
   const file=await this.audioFile(id);
   return file?{ok:true,data:file.data,name:file.name}:{ok:false,message:'음성 파일을 읽지 못했습니다.'};
  }finally{
   const record=await this.spoken(id).catch(()=>undefined);
   for(const file of [...record?.file&&/^[\w.-]+$/.test(record.file)?[join(this.options.root,record.file)]:[],join(this.options.root,'runs',id+'.json')])await rm(file,{force:true}).catch(()=>undefined);
  }
 }
 private async synthesize(id:string,answer:string):Promise<SpokenAnswer>{
  const spoken=speechText(answer);
  if(!spoken)return {state:'skipped',note:'읽을 글이 없어 음성을 만들지 않았습니다.'};
  const backend=await this.ttsBackend();
  if(!backend)return {state:'failed',note:(await this.settings()).tts==='off'?'음성 답변이 꺼져 있습니다(voice.tts = off).':'음성을 만들 수 있는 백엔드가 없습니다(OpenAI API 키, macOS say, 또는 Linux espeak-ng/piper 필요). '+(this.platform==='linux'?linuxTtsInstallHint:'')};
  await mkdir(this.options.root,{recursive:true,mode:0o700});
  const settings=await this.settings();
  if(backend==='openai'){
   try{
    const file=id+'.mp3';
    await writeFile(join(this.options.root,file),await this.openaiTts(spoken,settings.voice),{mode:0o600});
    return {state:'ready',file,mimeType:'audio/mpeg',backend};
   }catch(error){
    // A failed cloud request falls back to the local voice when there is one.
    this.options.onError?.(error);
    if(!await this.localTts())throw error;
   }
  }
  const engine=await this.localTts();
  if(engine&&engine.kind!=='macos')return {...await this.linuxTts(engine,id,spoken,settings.voice),backend:engine.kind};
  return {...await this.macosTts(id,spoken,settings.voice),backend:'macos'};
 }
 private async openaiTts(input:string,voice:string){
  const key=await this.options.keys.openai();if(!key)throw new Error('API 키 없음');
  const base=(this.options.openaiBase??'https://api.openai.com').replace(/\/+$/,'');
  const name=(openAiVoices as readonly string[]).includes(voice.toLowerCase())?voice.toLowerCase():'alloy';
  let last='';
  for(const model of ['gpt-4o-mini-tts','tts-1']){
   const response=await this.fetcher(base+'/v1/audio/speech',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},redirect:'error',signal:AbortSignal.timeout(120_000),body:JSON.stringify({model,voice:name,input,response_format:'mp3'})});
   if(response.ok){const data=Buffer.from(await response.arrayBuffer());if(!data.byteLength)throw new Error('빈 음성');return data;}
   last='HTTP '+response.status;await response.body?.cancel().catch(()=>undefined);
   if(![400,403,404].includes(response.status))break;
  }
  throw new Error(last);
 }
 /** The system voice of this machine (macOS say, Linux piper/espeak-ng) or null. */
 async localTts():Promise<LocalTtsEngine|null>{return detectLocalTts(this.platform,name=>this.which(name));}
 private async linuxTts(engine:Exclude<LocalTtsEngine,{kind:'macos'}>,id:string,input:string,voice:string):Promise<SpokenAnswer>{
  const directory=join(tmpdir(),'agentos-tts-'+randomUUID());
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
   const source=join(directory,'in.txt'),wav=join(directory,'out.wav');
   await writeFile(source,input,{mode:0o600});
   await linuxSynthesizeWav(engine,input,source,wav,{voice,path:this.path,cwd:directory,timeoutMs:300_000,openAiVoices});
   let output=wav,file=id+'.wav',mimeType='audio/wav';
   if(engine.ffmpeg){
    try{await runTool(engine.ffmpeg,opusArgs(wav,join(directory,'out.ogg')),{path:this.path,cwd:directory,timeoutMs:120_000});output=join(directory,'out.ogg');file=id+'.ogg';mimeType='audio/ogg';}
    catch(error){this.options.onError?.(error);}
   }
   await writeFile(join(this.options.root,file),await readFile(output),{mode:0o600});
   return {state:'ready',file,mimeType};
  }finally{await rm(directory,{recursive:true,force:true});}
 }
 private async macosTts(id:string,input:string,voice:string):Promise<SpokenAnswer>{
  const say=await this.which('say'),convert=await this.which('afconvert');
  if(!say||!convert)throw new Error('say/afconvert 없음');
  const directory=join(tmpdir(),'agentos-tts-'+randomUUID());
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
   const source=join(directory,'in.txt'),aiff=join(directory,'out.aiff'),file=id+'.m4a';
   await writeFile(source,input,{mode:0o600});
   const named=voice&&!(openAiVoices as readonly string[]).includes(voice.toLowerCase())?['-v',voice]:[];
   await run(say,[...named,'-o',aiff,'-f',source],{path:this.path,timeoutMs:300_000,cwd:directory});
   await run(convert,['-f','m4af','-d','aac',aiff,join(directory,'out.m4a')],{path:this.path,timeoutMs:120_000,cwd:directory});
   await rename(join(directory,'out.m4a'),join(this.options.root,file)).catch(async()=>{await writeFile(join(this.options.root,file),await readFile(join(directory,'out.m4a')),{mode:0o600});});
   return {state:'ready',file,mimeType:'audio/mp4'};
  }finally{await rm(directory,{recursive:true,force:true});}
 }
}
