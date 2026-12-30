import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRunState} from '@agent-os/contracts/native-agent';
import type {PrivateStore} from './config.ts';
import {baseTitle} from './discord-forum.ts';
import {clip,renderHead,RunFold,stateLine,statusSubtext,suppressNotifications,threadName} from './discord-live.ts';
import {balanceFences,discordTables} from './discord-tables.ts';
import type {NativeChannelGateway,NativeChildStatus} from './native-channel.ts';

/*
 * The end state of child agents' threads, posts and DM views (docs/discord-child-threads.md).
 *
 * The parent run's live view (discord-channel.ts) shows a child only while it is followed: a detached child, a restart, an upgrade
 * or a time-limit cancel would leave "⚡ 하위 에이전트 … 생각하는 중" forever. So which thread shows which child is kept in the private
 * store, and this reconciles it with the run records: on every child run's start and end, when the bot connects, and periodically.
 * Threads from before this record are found among the server's active threads and taken in one by one. Nothing is ever deleted.
 */

export const childThreadsFile='native-discord-child-threads.json';
const Snowflake=z.string().regex(/^\d{5,25}$/);
export const ChildThread=z.object({
 /** Where the child's view is: its thread or post, or (in a DM, or where no thread could be made) the conversation's channel. */
 channel:Snowflake,
 /** False: the view is a message in the conversation's channel; there is nothing to rename or archive. */
 thread:z.boolean(),
 parentChannel:Snowflake,
 guildId:Snowflake.nullable(),
 /** The child's sub-session and its newest run; null for a thread from before the record whose run could not be identified. */
 sessionId:z.uuid().nullable(),
 runId:z.uuid().nullable(),
 title:z.string().max(200).default(''),
 /** The forum of a child's post (its tags follow the state). */
 forum:Snowflake.nullable().default(null),
 worktree:z.boolean().default(false),
 /** The message showing the child's progress; `after`: the one of its earlier run, when it was continued in the same thread. */
 message:Snowflake.nullable().default(null),
 after:Snowflake.nullable().default(null),
 /** The thread's name as AgentOS set it last. */
 named:z.string().max(100).nullable().default(null),
 /** The end state of a thread from before the record whose run is not known, as its messages tell it. */
 assumed:z.enum(['succeeded','failed','cancelled','interrupted']).nullable().default(null),
 /** The run whose end is shown (status message and result); 'unknown' for a finished thread whose run is not known. */
 shown:z.string().max(40).nullable().default(null),
 endedAt:z.number().nullable().default(null),
 archived:z.boolean().default(false),
});
export type ChildThread=z.infer<typeof ChildThread>;
export const childThreadKey=(entry:Pick<ChildThread,'channel'|'thread'|'sessionId'>)=>entry.thread?entry.channel:entry.channel+':'+entry.sessionId;

/** The record of child views, and the threads looked at during backfill that are not ours to touch. */
export class ChildThreadRecords {
 #items=new Map<string,ChildThread>();
 #skipped=new Set<string>();
 #loaded:Promise<void>|undefined;
 #saving:Promise<unknown>=Promise.resolve();
 #dirty=false;
 constructor(readonly store:PrivateStore,readonly options:{max?:number;onError?:(message:string)=>void}={}){}
 load():Promise<void>{
  return this.#loaded??=(async()=>{
   try{
    const text=await this.store.get(childThreadsFile);
    const raw=text===undefined?{}:JSON.parse(text) as {entries?:unknown;skipped?:unknown};
    for(const item of Array.isArray(raw.entries)?raw.entries:[]){const entry=ChildThread.safeParse(item);if(entry.success&&!this.#items.has(childThreadKey(entry.data)))this.#items.set(childThreadKey(entry.data),entry.data);}
    for(const id of Array.isArray(raw.skipped)?raw.skipped:[])if(typeof id==='string')this.#skipped.add(id);
   }catch{this.options.onError?.('Discord 하위 에이전트 스레드 기록을 읽지 못했습니다. 새로 기록합니다.');}
  })();
 }
 get(key:string){return this.#items.get(key);}
 all(){return [...this.#items.entries()];}
 /** The newest record of a child's sub-session in `parentChannel` (a resumed child keeps its thread). */
 bySession(sessionId:string,parentChannel:string):ChildThread|undefined{
  let found:ChildThread|undefined;
  for(const item of this.#items.values())if(item.sessionId===sessionId&&item.parentChannel===parentChannel)found=item;
  return found;
 }
 put(entry:ChildThread){
  const key=childThreadKey(entry);
  this.#items.delete(key);this.#items.set(key,entry);
  const max=this.options.max??3000;
  // Settled ones leave first; an unfinished one is only dropped when nothing else is left.
  for(const [old,item] of this.#items){if(this.#items.size<=max)break;if(item.archived)this.#items.delete(old);}
  while(this.#items.size>max)this.#items.delete(this.#items.keys().next().value!);
  this.#save();
 }
 update(key:string,change:Partial<ChildThread>){
  const known=this.#items.get(key);
  if(!known)return;
  this.#items.set(key,{...known,...change});
  this.#save();
 }
 remove(key:string){if(this.#items.delete(key))this.#save();}
 skipped(id:string){return this.#skipped.has(id);}
 skip(id:string){
  this.#skipped.add(id);
  while(this.#skipped.size>3000)this.#skipped.delete(this.#skipped.values().next().value!);
  this.#save();
 }
 /** Changes made together are written once. */
 #save(){
  if(this.#dirty)return;
  this.#dirty=true;
  this.#saving=this.#saving.then(async()=>{
   this.#dirty=false;
   await this.store.set(childThreadsFile,JSON.stringify({entries:[...this.#items.values()],skipped:[...this.#skipped]}));
  }).catch(()=>{this.options.onError?.('Discord 하위 에이전트 스레드 기록을 저장하지 못했습니다.');});
 }
 flush(){return this.#saving.then(()=>undefined);}
}

// ---------------------------------------------------------------------------------------------------------------------------
// The owner's setting.

export const childThreadSettingsFile='native-discord-child-threads-settings.json';
const defaultArchiveMinutes=60;
const ChildThreadSettings=z.object({archiveMinutes:z.number().int().min(0).max(10_080).nullable().default(defaultArchiveMinutes)});
export async function readChildThreadSettings(store:Pick<PrivateStore,'get'>):Promise<z.infer<typeof ChildThreadSettings>>{
 const fallback={archiveMinutes:defaultArchiveMinutes};
 try{const text=await store.get(childThreadSettingsFile);return text===undefined?fallback:ChildThreadSettings.catch(fallback).parse(JSON.parse(text));}catch{return fallback;}
}
const minutes=(input:unknown)=>{
 if(input==='off'||input===null)return null;
 const value=typeof input==='string'&&/^\d+$/.test(input.trim())?Number(input):input;
 if(typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=10_080)return value;
 throw new AppError('invalid_input','0~10080(분) 또는 off여야 합니다.',422);
};
/** Rows for agentos-settings.ts. */
export function childThreadSettingRows(store:Pick<PrivateStore,'get'|'set'>){
 return [
  {key:'discord.childThreadArchiveMinutes',group:'Discord',description:'하위 에이전트의 Discord 스레드·게시물을 끝난 뒤 몇 분 지나 보관할지. 다시 이어서 실행하면 보관이 풀립니다. off면 보관하지 않습니다(Discord의 자동 보관만 적용). 스레드는 지우지 않습니다. 기본 60.',values:'0 ~ 10080 | off',who:'manager' as const,
   read:async()=>(await readChildThreadSettings(store)).archiveMinutes??'off',parse:minutes,write:async(value:unknown)=>{await store.set(childThreadSettingsFile,JSON.stringify({archiveMinutes:value as number|null}));}},
 ];
}

// ---------------------------------------------------------------------------------------------------------------------------
// Reconciling.

/** Where the answer stops in a child's thread; the whole record stays in the AgentOS conversation. */
export const childAnswerLimit=8000;
/** A child agent's thread as AgentOS names it (threadName): the only names backfill looks at. */
const childName=/^(?:⚡|⏰|✅|❌|🚫|⚠️) (?:하위 에이전트|완료|실패|취소|중단)(?: · |$)/u;
const finalName=/^(?:✅|❌|🚫|⚠️) /u;
/** The first message AgentOS writes in a child's thread or post: what proves the thread is a child's. */
const childIntroStart=/^(?:🤖|↩️) \*\*하위 에이전트\*\*/u;
/** A message showing a run still at work. */
const workingView=/(?:생각하는 중|생각 중|작성 중|^-# (?:⚡|⏰) |^-# [^\n]*…$)/mu;
/** The state line a finished child's result carries: its end is already in the thread. */
const endLine=/^-# (✅ 완료|❌ 실패|🚫 취소됨|⚠️ 중단됨)$/mu;
const endStates={'✅ 완료':'succeeded','❌ 실패':'failed','🚫 취소됨':'cancelled','⚠️ 중단됨':'interrupted'} as const;
const discordEpoch=1_420_070_400_000;
export const snowflakeTime=(id:string)=>Number(BigInt(id)>>22n)+discordEpoch;

const RateLimit=z.object({retry_after:z.number().nonnegative(),global:z.boolean().optional()});
const Listed=z.object({id:Snowflake,content:z.string().default(''),author:z.object({id:Snowflake}).loose()}).loose();
const ActiveThread=z.object({id:Snowflake,name:z.string(),owner_id:Snowflake.optional(),parent_id:Snowflake.nullish(),last_message_id:Snowflake.nullish(),thread_metadata:z.object({archived:z.boolean().optional(),locked:z.boolean().optional()}).loose().optional()}).loose();
const Posted=z.object({id:Snowflake});

export interface ChildThreadTiming {
 /** Between two threads that needed requests (default 3 s): several hundred stale threads are worked off without reaching rate limits. */
 paceMs?:number;
 /** How long after a run ended its thread is changed, so a title written from its answer has arrived (default 20 s). */
 settleMs?:number;
 /** The same for an interrupted run, which a restart or upgrade may continue right away (default 2 minutes). */
 interruptedMs?:number;
 /** How often the record is checked against the runs (default 5 minutes), and the server's threads looked through (default 6 hours). */
 sweepMs?:number;
 backfillMs?:number;
 /** A thread whose run cannot be identified counts as dead after this long without a message (default 24 hours). */
 deadAfterMs?:number;
 /** Overrides the setting discord.childThreadArchiveMinutes (tests). */
 archiveAfterMs?:number|null;
}
export interface ChildThreadHost {
 readonly store:PrivateStore;
 readonly records:ChildThreadRecords;
 readonly agent:NativeChannelGateway;
 /** One Discord request; a 429 comes back as it is. */
 request(method:'GET'|'POST'|'PATCH',path:string,body?:object):Promise<Response>;
 /** One request after another per channel, shared with the live views. */
 lane<T>(channelId:string,task:()=>Promise<T>):Promise<T>;
 /** The tags a child's forum post should carry, or null to leave them. */
 tags(entry:ChildThread,state:NativeRunState,current:readonly string[]):Promise<string[]|null>;
 botId():string|null;
 /** The servers whose active threads backfill looks through. */
 guilds():readonly string[];
 redact(text:string):string;
 report(message:string):void;
}
/** Discord asked to wait: this item (or, when global, everything) is tried again after it. */
class Limited extends Error{constructor(readonly ms:number,readonly global:boolean){super('Discord rate limit');}}
/** Discord refused (no permission) or the channel is gone. */
class Refused extends Error{constructor(readonly status:number){super('Discord HTTP '+status);}}

export class ChildThreadReconciler {
 /** Views a live view still draws (by run id): left alone until it lets go. */
 #held=new Map<string,number>();
 /** Work waiting: when each key is due. Backfill candidates are keyed 'legacy:<thread>'. */
 #due=new Map<string,number>();
 /** What just happened (a run started or ended, a view let go): handled before the backlog of old records and threads. */
 #urgent=new Set<string>();
 #blocked=new Map<string,number>();
 #legacy=new Map<string,z.infer<typeof ActiveThread>>();
 #attempts=new Map<string,number>();
 #pausedUntil=0;
 #signal:AbortSignal|undefined;
 #timer:NodeJS.Timeout|undefined;
 #sweeper:NodeJS.Timeout|undefined;
 #pumping=false;
 #backfilled=0;
 #reported=new Set<string>();
 constructor(readonly host:ChildThreadHost,readonly timing:ChildThreadTiming={}){}

 /** Connected: check everything recorded, then look for stale threads from before the record. */
 start(signal:AbortSignal){
  if(signal.aborted)return;
  if(this.#signal===signal){this.#sweep(true);return;}
  this.stop();
  this.#signal=signal;
  this.#backfilled=0;
  this.#sweeper=setInterval(()=>this.#sweep(false),this.timing.sweepMs??300_000);
  this.#sweeper.unref?.();
  signal.addEventListener('abort',()=>{if(this.#signal===signal)this.stop();},{once:true});
  void this.host.records.load().then(()=>{if(this.#signal===signal)this.#sweep(true);});
 }
 stop(){
  this.#signal=undefined;
  clearTimeout(this.#timer);clearInterval(this.#sweeper);
  this.#due.clear();this.#urgent.clear();this.#blocked.clear();this.#legacy.clear();
 }
 hold(runId:string){this.#held.set(runId,(this.#held.get(runId)??0)+1);}
 release(runId:string){
  const count=(this.#held.get(runId)??0)-1;
  if(count>0){this.#held.set(runId,count);return;}
  this.#held.delete(runId);
  for(const [key,entry] of this.host.records.all())if(entry.runId===runId){this.#urgent.add(key);this.#queue(key);}
  this.#arm();
 }
 /** A child run started or ended. */
 changed(sessionId:string){
  for(const [key,entry] of this.host.records.all())if(entry.sessionId===sessionId){this.#urgent.add(key);this.#queue(key);}
  this.#arm();
 }

 #queue(key:string,at=Date.now()){
  if(!this.#signal)return;
  const known=this.#due.get(key);
  if(known===undefined||at<known)this.#due.set(key,at);
 }
 /** `all`: also the archived ones (on connecting: a run may have continued while nothing listened). */
 #sweep(all:boolean){
  if(!this.#signal)return;
  for(const [key,entry] of this.host.records.all())if(all||!entry.archived)this.#queue(key);
  if(Date.now()-this.#backfilled>=(this.timing.backfillMs??21_600_000)){this.#backfilled=Date.now();this.#queue('backfill');}
  this.#arm();
 }
 #when(key:string,due:number){return Math.max(due,this.#blocked.get(key)??0,this.#pausedUntil);}
 #arm(){
  clearTimeout(this.#timer);
  if(!this.#signal||this.#pumping||!this.#due.size)return;
  let next=Infinity;
  for(const [key,due] of this.#due)next=Math.min(next,this.#when(key,due));
  this.#timer=setTimeout(()=>void this.#pump(),Math.min(2_147_483_647,Math.max(0,next-Date.now())));
  this.#timer.unref?.();
 }
 async #pump(){
  const signal=this.#signal;
  if(!signal||this.#pumping)return;
  this.#pumping=true;
  try{
   while(this.#signal===signal&&!signal.aborted){
    const now=Date.now();
    let key:string|undefined,best=Infinity,first=false;
    for(const [candidate,due] of this.#due){
     const at=this.#when(candidate,due),urgent=this.#urgent.has(candidate);
     if(at<=now&&(urgent&&!first||urgent===first&&at<best)){key=candidate;best=at;first=urgent;}
    }
    if(key===undefined)break;
    this.#due.delete(key);this.#blocked.delete(key);
    if(await this.#one(key,signal))await delay(this.timing.paceMs??3_000,undefined,{signal,ref:false}).catch(()=>undefined);
   }
  }finally{this.#pumping=false;this.#arm();}
 }
 /** Handles one item; true when it asked Discord for something (the next one waits its turn). */
 async #one(key:string,signal:AbortSignal):Promise<boolean>{
  const used={requests:0};
  try{
   const later=key==='backfill'?await this.#list(used):key.startsWith('legacy:')?await this.#takeIn(key.slice(7),used):await this.#reconcile(key,used);
   this.#attempts.delete(key);
   if(later!==null)this.#queue(key,later);else this.#urgent.delete(key);
  }catch(error){
   if(signal.aborted||this.#signal!==signal)return false;
   if(error instanceof Limited){
    const until=Date.now()+error.ms;
    if(error.global)this.#pausedUntil=until;else this.#blocked.set(key,until);
    this.#queue(key);
   }else{
    const attempts=(this.#attempts.get(key)??0)+1;
    this.#attempts.set(key,attempts);
    // A transient failure is tried again a few times; the next sweep starts over.
    if(attempts<4)this.#queue(key,Date.now()+30_000*attempts);
    else{
     this.#attempts.delete(key);this.#urgent.delete(key);
     // Discord keeps refusing this one: not before an hour, so it cannot fill every sweep.
     if(error instanceof Error&&error.message.startsWith('HTTP '))this.#blocked.set(key,Date.now()+3_600_000);
    }
    if(!this.#reported.has('failed')){this.#reported.add('failed');this.host.report('Discord 하위 에이전트 스레드를 정리하지 못했습니다'+(error instanceof Error?'('+error.message+')':'')+'. 나중에 다시 시도합니다.');}
   }
  }
  return used.requests>0;
 }
 async #call(used:{requests:number},method:'GET'|'POST'|'PATCH',path:string,body?:object):Promise<unknown>{
  used.requests++;
  const response=await this.host.request(method,path,body);
  if(response.status===429){
   const limit=RateLimit.safeParse(await response.json().catch(()=>null));
   throw new Limited(limit.success?Math.max(1,Math.ceil(limit.data.retry_after*1000)):60_000,limit.success&&!!limit.data.global);
  }
  if(response.status===403||response.status===404){await response.body?.cancel();throw new Refused(response.status);}
  if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
  return response.status===204?null:response.json().catch(()=>null);
 }
 async #messages(used:{requests:number},channel:string,query:string){
  const raw=await this.#call(used,'GET',`/channels/${channel}/messages?${query}`);
  return (Array.isArray(raw)?raw:[]).flatMap(item=>{const message=Listed.safeParse(item);return message.success?[message.data]:[];});
 }

 /** Makes one record's view match its runs; resolves with when to look again, or null. */
 async #reconcile(key:string,used:{requests:number}):Promise<number|null>{
  const records=this.host.records;
  const entry=records.get(key);
  if(!entry||entry.runId&&this.#held.has(entry.runId))return null;
  if(entry.sessionId&&!this.host.agent.childStatus)return null;
  const status:NativeChildStatus|null=entry.sessionId?await this.host.agent.childStatus!({sessionId:entry.sessionId}):null;
  if(status&&this.#held.has(status.runId))return null;
  try{
   if(status&&(status.state==='running'||status.state==='queued')){
    // Continued after it had ended (from the web, the CLI, resume_agent): open again and shown as working.
    if(entry.shown!==null||entry.archived){
     const name=this.#name('running',entry,status);
     if(entry.thread){await this.#patch(used,entry,{archived:false,name});records.update(key,{named:name});}
     records.update(key,{runId:status.runId,shown:null,endedAt:null,archived:false,message:null,after:entry.message??entry.after});
    }else if(entry.runId!==status.runId)records.update(key,{runId:status.runId});
    return null;
   }
   // No record of the run any more (the conversation was deleted, or it was never identified): it is over.
   const runId=status?.runId??entry.runId??'unknown';
   const state:NativeRunState=status?.state??entry.assumed??'interrupted';
   const shownAlready=entry.shown==='unknown'&&!status||entry.shown===runId;
   const endedAt=shownAlready&&entry.endedAt!==null?entry.endedAt:status?.finishedAt??entry.endedAt??Date.now();
   // A message in a conversation's channel that was never posted, of a run nobody knows: nothing to show.
   if(!status&&!entry.thread&&!entry.message){records.remove(key);return null;}
   if(!shownAlready){
    const settle=state==='interrupted'?this.timing.interruptedMs??120_000:this.timing.settleMs??20_000;
    if(status&&endedAt+settle>Date.now())return endedAt+settle;
    // Discord archives quiet threads by itself, and an archived one takes no edits: opened first.
    if(entry.thread){await this.#patch(used,entry,{archived:false});records.update(key,{archived:false});}
    const message=await this.#showEnd(used,key,entry,status,state);
    records.update(key,{runId:status?.runId??entry.runId,shown:runId,endedAt,message});
   }
   const current=records.get(key)!;
   if(!current.thread){
    // A message in a conversation's channel: nothing more to do, the record can go.
    records.remove(key);
    return null;
   }
   const prefix=threadName(state,'');
   // Only the state matters here: a title the live view or the owner gave stays.
   if(!(!status&&current.named&&finalName.test(current.named))&&!(current.named===prefix||current.named?.startsWith(prefix+' · '))){
    const name=this.#name(state,current,status);
    const tags=await this.host.tags(current,state,[]).catch(()=>null);
    await this.#patch(used,current,{archived:false,name,...tags?{applied_tags:tags}:{}});
    records.update(key,{named:name,archived:false});
   }
   if(records.get(key)!.archived)return null;
   const after=this.timing.archiveAfterMs!==undefined?this.timing.archiveAfterMs:await readChildThreadSettings(this.host.store).then(value=>value.archiveMinutes===null?null:value.archiveMinutes*60_000);
   if(after===null)return null;
   if(endedAt+after>Date.now())return endedAt+after;
   await this.#patch(used,current,{archived:true});
   records.update(key,{archived:true});
   return null;
  }catch(error){
   if(!(error instanceof Refused))throw error;
   // Deleted in Discord: forgotten. Not allowed: said once, and not tried again for this run.
   if(error.status===404){records.remove(key);return null;}
   records.update(key,{shown:status?.runId??entry.runId??'unknown',named:entry.thread?this.#name(status?.state??'interrupted',entry,status):entry.named,endedAt:entry.endedAt??Date.now(),archived:true});
   if(!this.#reported.has('refused')){this.#reported.add('refused');this.host.report('Discord 하위 에이전트 스레드의 상태를 바꾸지 못했습니다(HTTP 403). 봇에 "스레드 관리"·"메시지 기록 보기" 권한이 있는지 확인하세요.');}
   return null;
  }
 }
 #name(state:NativeRunState,entry:ChildThread,status:NativeChildStatus|null){
  return threadName(state,entry.title||baseTitle(entry.named??'')||clip(status?.title??'',60));
 }
 async #patch(used:{requests:number},entry:ChildThread,body:Record<string,unknown>){
  await this.#call(used,'PATCH','/channels/'+entry.channel,body);
 }
 /**
  * The status message becomes the end state with the result under it, unless the thread shows the result already. Every step can be
  * repeated (a rate limit or a restart in the middle): what is there already is not posted again.
  */
 async #showEnd(used:{requests:number},key:string,entry:ChildThread,status:NativeChildStatus|null,state:NativeRunState):Promise<string|null>{
  const fold=new RunFold(status?.runId??entry.runId??'unknown','task');
  if(status&&this.host.agent.watch){
   try{const stop=await this.host.agent.watch(status.runId,event=>{if(event.runId===status.runId)fold.apply(event);});stop();}catch{/* the state line alone is shown */}
  }
  fold.state=state;fold.tools.clear();fold.pending='';
  const head=[renderHead(fold),'-# '+stateLine(fold),statusSubtext(fold,{},status?.finishedAt??0)].filter(Boolean).join('\n\n');
  const finalText=status?.finalText?.trim()||fold.lastText.trim();
  const failure=()=>{
   const prefix='에이전트 실행 '+(state==='cancelled'?'취소':state==='interrupted'?'중단':'실패');
   const reason=status?status.errorMessage??fold.errorMessage:'실행 기록을 확인할 수 없어 닫았습니다.';
   return (reason?prefix+': '+this.host.redact(reason):prefix+'.').slice(0,900);
  };
  const result=this.host.redact(state==='succeeded'?clip(finalText,childAnswerLimit)||'답변을 남기지 않았습니다.':failure());
  const chunks=[...balanceFences(split(discordTables(result)))];
  const recent=await this.#messages(used,entry.channel,'limit=30').catch(error=>{if(error instanceof Refused&&error.status===403)return [];throw error;});
  const bot=this.host.botId();
  // What an earlier run of a continued child left in the thread says nothing about this one.
  const after=entry.after?BigInt(entry.after):0n;
  const own=recent.filter(message=>message.author.id===bot&&BigInt(message.id)>after&&!childIntroStart.test(message.content));
  const joined=head+'\n\n'+(chunks[0]??'');
  const planned=clip(joined.length<=1990?joined:head,2000),rest=joined.length<=1990?chunks.slice(1):chunks;
  const has=(content:string)=>own.some(message=>message.content.trim()===content.trim());
  let message=own.find(item=>item.content.trim()===planned.trim())?.id??null;
  if(!message){
   const sample=(chunks[0]??'').trim().slice(0,160);
   // In a conversation's channel only the child's own message counts: other state lines there are the parent's or a sibling's.
   // A view still at work (its activity log quotes the reply as it came) is not the result: it is about to be replaced.
   const said=entry.thread&&own.some(item=>endLine.test(item.content)||item.id!==entry.message&&!workingView.test(item.content)&&sample.length>=12&&item.content.includes(sample));
   const old=entry.message?recent.find(item=>item.id===entry.message):undefined;
   // A message that already shows an end (the live view's last) is left as it is.
   if(old&&endLine.test(old.content))return old.id;
   const content=said?clip(head,2000):planned;
   if(entry.message){
    try{await this.host.lane(entry.channel,()=>this.#call(used,'PATCH',`/channels/${entry.channel}/messages/${entry.message}`,{content,allowed_mentions:{parse:[]}}));message=entry.message;}
    catch(error){if(!(error instanceof Refused&&error.status===404))throw error;}
   }
   if(said)return message;
   message??=await this.#send(used,entry.channel,content);
   this.host.records.update(key,{message});
  }
  for(const content of rest)if(!has(content))await this.#send(used,entry.channel,content);
  return message;
 }
 async #send(used:{requests:number},channel:string,content:string){
  return Posted.parse(await this.host.lane(channel,()=>this.#call(used,'POST',`/channels/${channel}/messages`,{content,allowed_mentions:{parse:[]},flags:suppressNotifications}))).id;
 }

 /** The bot's own child threads still active on the servers that are not recorded: queued to be taken in one at a time. */
 async #list(used:{requests:number}):Promise<number|null>{
  const bot=this.host.botId();
  if(!bot)return null;
  for(const guild of this.host.guilds()){
   let raw:unknown;
   try{raw=await this.#call(used,'GET',`/guilds/${guild}/threads/active`);}
   catch(error){if(error instanceof Refused)continue;throw error;}
   const threads=(raw as {threads?:unknown}|null)?.threads;
   for(const item of Array.isArray(threads)?threads:[]){
    const thread=ActiveThread.safeParse(item);
    if(!thread.success)continue;
    const {id,name,owner_id,thread_metadata}=thread.data;
    if(owner_id!==bot||!childName.test(name)||thread_metadata?.locked||this.host.records.get(id)||this.host.records.skipped(id))continue;
    this.#legacy.set(id,thread.data);
    this.#queue('legacy:'+id);
   }
  }
  return null;
 }
 /** One thread from before the record: identified by its first message, then by the run that started with that task then. */
 async #takeIn(id:string,used:{requests:number}):Promise<number|null>{
  const thread=this.#legacy.get(id),records=this.host.records,bot=this.host.botId();
  if(!thread||records.get(id)||!this.host.agent.findChild)return null;
  try{
   const oldest=await this.#messages(used,id,'after=0&limit=10');
   const intro=oldest.filter(message=>message.author.id===bot&&childIntroStart.test(message.content)).sort((a,b)=>BigInt(a.id)<BigInt(b.id)?-1:1)[0];
   if(!intro){records.skip(id);return null;}
   const task=intro.content.split('\n').filter(line=>line.startsWith('> ')).map(line=>line.slice(2)).join('\n');
   const found=await this.host.agent.findChild({task,at:snowflakeTime(id)});
   const recent=await this.#messages(used,id,'limit=30');
   const message=recent.find(item=>item.author.id===bot&&item.id!==intro.id&&workingView.test(item.content))?.id??null;
   const lastAt=snowflakeTime(thread.last_message_id??id),final=finalName.test(thread.name);
   const ending=recent.find(item=>item.author.id===bot&&endLine.test(item.content));
   const assumed=ending?endStates[endLine.exec(ending.content)![1] as keyof typeof endStates]:null;
   const base={channel:id,thread:true,parentChannel:thread.parent_id??id,guildId:null,title:'',forum:thread.parent_id??null,worktree:false,message,after:null,named:thread.name,archived:false,runId:null,assumed};
   if(found.sessionId)records.put({...base,sessionId:found.sessionId,shown:null,endedAt:null});
   else if(final)records.put({...base,sessionId:null,shown:'unknown',endedAt:lastAt});
   // Unidentified and apparently working: only closed once it is clearly dead.
   // Its messages show how it ended, only its name was left behind.
   else if(assumed)records.put({...base,sessionId:null,shown:'unknown',endedAt:lastAt});
   else if(!found.working&&Date.now()-lastAt>(this.timing.deadAfterMs??86_400_000))records.put({...base,sessionId:null,shown:null,endedAt:lastAt});
   else return null;
   this.#legacy.delete(id);
   this.#queue(id);
   return null;
  }catch(error){
   if(!(error instanceof Refused))throw error;
   records.skip(id);
   return null;
  }
 }
}

/** Pieces of at most 1900 characters, cut at line or word ends where there is one. */
function* split(text:string){
 let rest=text;
 while(rest.length>1900){
  const line=rest.lastIndexOf('\n',1900),space=rest.lastIndexOf(' ',1900);
  let at=line>500?line+1:space>500?space+1:1900;
  if(at===1900&&/[\ud800-\udbff]/.test(rest[at-1]!))at--;
  yield rest.slice(0,at);
  rest=rest.slice(at);
 }
 if(rest)yield rest;
}
