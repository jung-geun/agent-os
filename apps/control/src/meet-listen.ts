import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {MeetListenChunk,MeetListenStart,MeetPushToTalk,type MeetLine,type MeetListenView,type MeetSource} from '@agent-os/contracts/meet-listen';
import {wavFromPcm16,resamplePcm16} from './native-voice-live.ts';
import {sniffAudio,type NativeVoice} from './native-voice.ts';
import type {MeetRetention} from './meet-retention.ts';
import type {MeetRealtime} from './meet-realtime.ts';

const leaseMs=20_000,maxMeetingMs=8*60*60_000,maxLines=15_000,saveEveryMs=15_000;
interface Session extends MeetListenView {owner:string;link:string;realtime:MeetRealtime|null;leaseUntil:number;abort:AbortController;pending:Set<MeetSource|'ptt'>;last:Partial<Record<MeetSource,number>>;/** Lines in the last partial save, when it started, and whether it still runs. */saved:number;savedAt:number;saving:boolean}
interface Options {retention?:MeetRetention;realtime?:()=>Promise<MeetRealtime|null>;voice:Pick<NativeVoice,'backends'|'settings'|'transcribe'>;now?:()=>number;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>}
export class MeetListening {
 #active=new Map<string,Session>();
 #starting=new Set<string>();
 #sweep:ReturnType<typeof setInterval>;
 constructor(private readonly options:Options){this.#sweep=setInterval(()=>{this.sweep();this.checkpoint();},5000);this.#sweep.unref();}
 private now(){return this.options.now?.()??Date.now();}
 private audit(type:string,session:Session){void this.options.audit?.(type,{id:session.id,owner:session.owner}).catch(()=>undefined);}
 sweep(){for(const session of this.#active.values())if(session.leaseUntil<=this.now()||session.startedAt+maxMeetingMs<=this.now())void this.finish(session).catch(()=>undefined);}
 /** Saves new lines while listening, so a crash loses seconds and not the meeting. Only the timer calls it: no chunk waits for it or sees it fail. */
 private checkpoint(){
  const now=this.now();
  for(const session of this.#active.values()){
   if(session.saving||session.lines.length<=session.saved||now-session.savedAt<saveEveryMs)continue;
   const count=session.lines.length;session.saving=true;session.savedAt=now;
   // A failed save is tried again at the next interval.
   void this.keep(session).then(()=>{session.saved=count;},()=>undefined).finally(()=>{session.saving=false;});
  }
 }
 private async keep({owner,link,id,title,startedAt,stoppedAt,lines}:Session){await this.options.retention?.save(owner,link,{id,title,startedAt,stoppedAt,lines});}
 private async finish(session:Session){
  if(session.stoppedAt!==null)return;
  session.stoppedAt=this.now();session.abort.abort();session.realtime?.close();this.#active.delete(session.owner);this.audit('meet.listen.stopped',session);
  await this.keep(session);
 }
 async start(owner:string,input:unknown){
  const draft=MeetListenStart.parse(input);this.sweep();
  if(this.#active.has(owner)||this.#starting.has(owner))throw new AppError('conflict','다른 AgentOS 탭에서 이미 듣고 있습니다.',409);
  this.#starting.add(owner);
  try{
   const settings=await this.options.voice.settings(),backends=await this.options.voice.backends();
   if(!(settings.stt==='auto'?backends.some(key=>key!=='local'):settings.stt!=='off'&&settings.stt!=='local'&&backends.includes(settings.stt)))
    throw new AppError('conflict','음성 인식 설정에서 OpenAI 또는 Gemini API 연결을 선택하세요. 임시 음성 파일이 필요한 로컬 인식은 쓰지 않습니다.',409);
   const realtime=await this.options.realtime?.().catch(()=>null)??null;
   const now=this.now(),session:Session={id:randomUUID(),owner,realtime,link:draft.link,title:draft.title,startedAt:now,stoppedAt:null,leaseUntil:now+leaseMs,lines:[],abort:new AbortController(),pending:new Set(),last:{},saved:0,savedAt:now,saving:false};
   this.#active.set(owner,session);this.audit('meet.listen.started',session);return {id:session.id};
  }finally{this.#starting.delete(owner);}
 }
 private active(owner:string,id:string){
  this.sweep();const session=this.#active.get(owner);
  if(!session||session.id!==id)throw new AppError('not_found','함께 듣기가 끝났습니다. 다시 시작하려면 새로 확인하세요.',404);
  return session;
 }
 current(owner:string,id:string):MeetListenView{const {title,startedAt,stoppedAt,lines}=this.active(owner,id);return {id,title,startedAt,stoppedAt,lines:[...lines]};}
 heartbeat(owner:string,id:string){this.active(owner,id).leaseUntil=this.now()+leaseMs;return {ok:true};}
 async stop(owner:string,id:string){const session=this.#active.get(owner);if(session?.id===id)await this.finish(session);return {ok:true};}
 async pushToTalk(owner:string,id:string,input:unknown){
  const session=this.active(owner,id),{data}=MeetPushToTalk.parse(input);
  if(session.pending.has('ptt'))throw new AppError('conflict','이전 음성 질문을 확인하는 중입니다.',409);
  const bytes=Buffer.from(data,'base64'),kind=sniffAudio(bytes);
  if(!kind||kind.seconds&&kind.seconds>12)throw new AppError('invalid_input','음성 질문을 10초 이내로 다시 녹음하세요.',422);
  session.pending.add('ptt');
  const signal=AbortSignal.any([session.abort.signal,AbortSignal.timeout(15_000)]);
  try{
   const result=await this.options.voice.transcribe({data:bytes,name:'question.'+kind.extension,mimeType:kind.mimeType,seconds:kind.seconds},signal,{memoryOnly:true});
   signal.throwIfAborted();this.active(owner,id);
   if(!result.ok)throw new AppError('voice_failed','음성 질문을 글로 옮기지 못했습니다.',502);
   return {text:result.text.slice(0,2000)};
  }finally{session.pending.delete('ptt');}
 }
 async chunk(owner:string,id:string,input:unknown):Promise<{line:MeetLine|null}>{
  const session=this.active(owner,id),chunk=MeetListenChunk.parse(input),at=this.now();
  if(session.pending.has(chunk.source)||(session.last[chunk.source]??-Infinity)>at-1800)throw new AppError('conflict','이 소리의 이전 전사를 기다려 주세요.',409);
  if(session.lines.length>=maxLines)throw new AppError('conflict','전사 길이 한도에 도달했습니다.',409);
  const pcm=Buffer.from(chunk.pcm,'base64');
  if(pcm.length%2||pcm.length<chunk.rate||pcm.length>chunk.rate*2*5)throw new AppError('invalid_input','함께 듣기 음성 길이가 올바르지 않습니다.',422);
  if(pcm.every(value=>value===0))return {line:null};
  session.last[chunk.source]=at;session.pending.add(chunk.source);
  const signal=AbortSignal.any([session.abort.signal,AbortSignal.timeout(15_000)]);
  try{
   let text:string|undefined;
   const realtime=session.realtime;
   if(realtime){
    try{text=await realtime.transcribe(chunk.source,pcm,chunk.rate,AbortSignal.any([signal,AbortSignal.timeout(6500)]));}
    catch{if(session.realtime===realtime){realtime.close();session.realtime=null;}}
   }
   if(text===undefined){
    signal.throwIfAborted();
    const audio=wavFromPcm16(resamplePcm16(pcm,chunk.rate,16000),16000);
    const answer=await this.options.voice.transcribe({data:audio,name:'meet.wav',mimeType:'audio/wav',seconds:pcm.length/chunk.rate/2},signal,{memoryOnly:true,allowEmpty:true});
    if(!answer.ok)throw new AppError('voice_failed','음성을 글로 옮기지 못했습니다. 음성 설정과 연결을 확인하세요.',502);
    text=answer.text;
   }
   this.active(owner,id);signal.throwIfAborted();text=text.trim().slice(0,2500);
   if(!text)return {line:null};
   const line:MeetLine={id:randomUUID(),source:chunk.source,text,at};session.lines.push(line);return {line};
  }finally{session.pending.delete(chunk.source);}
 }
 async close(){clearInterval(this.#sweep);await Promise.allSettled([...this.#active.values()].map(session=>this.finish(session)));}
}
