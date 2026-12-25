import {isDeepStrictEqual} from 'node:util';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import type {BackgroundJob,BackgroundJobs} from './native-async.ts';
import type {WorkerResult} from './project-wake.ts';

// Only calls already admitted by the run's tool/permission guards. A wait_agent job is
// deliberately not retained: the child itself owns the wake after handoff.
const safe=new Set(['exec','web_search','web_fetch','browser','memory_search','session_search']);
/** Where a job belongs; `sessionId` is the session of its run (a sub-agent's differs from the conversation). */
export interface JobPlace {conversationId:string;sessionId:string;parentRunId:string;requester:NativeRequester|null}
interface Entry extends JobPlace {cancel():void;release():void;timer?:NodeJS.Timeout}
export class DetachedJobs {
 private readonly entries=new Map<BackgroundJob,Entry>();
 // Keep bounded, masked results for a follow-up's jobs tool. Never retain its model, tools or run.
 private readonly history=new Map<string,JobPlace&{job:BackgroundJob}>();
 get size(){return this.entries.size;}
 /** Whether the job `jobId` of the run `runId` still runs apart from its run. */
 has(runId:string,jobId:string){for(const [job,entry] of this.entries)if(entry.parentRunId===runId&&job.id===jobId)return true;return false;}
 /** The jobs still running apart from their run, with the conversation each belongs to. */
 open():{conversationId:string;parentRunId:string;job:BackgroundJob}[]{return [...this.entries].map(([job,entry])=>({conversationId:entry.conversationId,parentRunId:entry.parentRunId,job}));}
 visible(conversationId:string,requester:NativeRequester|null){
  // Nobody (a guest's or member's run, or one that keeps nothing) sees no job from outside itself.
  if(!requester)return [];
  // By value: a requester read back from a job record may order its fields differently.
  const same=(e:JobPlace)=>e.conversationId===conversationId&&isDeepStrictEqual(e.requester,requester);
  return [...[...this.entries].filter(([,entry])=>same(entry)).map(([job])=>job),...[...this.history.values()].filter(same).map(e=>e.job)];
 }
 /** A sub-agent's own jobs a restart took over, for the run that continues its sub-session. */
 recoveredOf(sessionId:string){
  return [...[...this.entries].filter(([job,entry])=>job.recovered&&entry.sessionId===sessionId).map(([job])=>job),...[...this.history.values()].filter(e=>e.job.recovered&&e.sessionId===sessionId).map(e=>e.job)];
 }
 /** Whom a job that runs apart from its run works for; null: it does not (any more). */
 requesterOf(job:BackgroundJob){return this.entries.get(job)?.requester??null;}
 /** The owner stops one job of a conversation (or of its sub-agent `conversationId`). */
 cancelOf(conversationId:string,runId:string,jobId:string){
  for(const [job,entry] of this.entries)if(entry.parentRunId===runId&&job.id===jobId&&(entry.conversationId===conversationId||entry.sessionId===conversationId))return this.cancel(job);
  return false;
 }
 cancel(job:BackgroundJob){
  const entry=this.entries.get(job);if(!entry)return false;
  entry.cancel();
  if(this.entries.delete(job))this.remember(job,entry);
  return true;
 }
 constructor(private readonly completed:(result:WorkerResult,job:BackgroundJob)=>void){}
 keep(job:BackgroundJob,jobs:BackgroundJobs,conversationId:string,parentRunId:string,requester:NativeRequester,limit:number,ms:number){
  if(!safe.has(job.tool)||this.entries.size>=limit)return false;
  const timer=setTimeout(()=>jobs.expire(job,'분리 실행 시간 한도를 넘어서 멈췄습니다.'),ms);timer.unref();
  this.entries.set(job,{conversationId,sessionId:conversationId,parentRunId,requester,timer,cancel:()=>{jobs.cancel({id:job.id});},release:()=>jobs.release(job)});
  job.detached=true;jobs.host.changed(job);return true;
 }
 /** A job taken over after a restart (native-durable-jobs.ts): it runs apart from any run. */
 adopt(job:BackgroundJob,place:JobPlace,control:{cancel():void;release():void}){
  job.detached=true;
  // It replaces what this process still remembers of it.
  this.history.delete(place.parentRunId+job.id);
  for(const [live,entry] of this.entries)if(entry.parentRunId===place.parentRunId&&live.id===job.id){clearTimeout(entry.timer);this.entries.delete(live);}
  this.entries.set(job,{...place,cancel:control.cancel,release:control.release});
 }
 /** A finished job the conversation's `jobs` tool still shows and returns. */
 remember(job:BackgroundJob,place:JobPlace){
  for(const [live,entry] of this.entries)if(entry.parentRunId===place.parentRunId&&live.id===job.id){clearTimeout(entry.timer);this.entries.delete(live);}
  if(this.history.size>=128)this.history.delete(this.history.keys().next().value!);
  this.history.set(place.parentRunId+job.id,{conversationId:place.conversationId,sessionId:place.sessionId,parentRunId:place.parentRunId,requester:place.requester,job:{...job,done:Promise.resolve()}});
 }
 finish(job:BackgroundJob,mask:(s:string)=>string,state=job.state,text=job.text??''){
  const entry=this.entries.get(job);if(!entry||job.recovered)return false;
  clearTimeout(entry.timer);this.entries.delete(job);
  job.text=mask(text).slice(0,6000);job.label=mask(job.label);
  this.remember({...job,state},entry);
  if(state!=='cancelled'&&!job.waits)this.completed({jobId:job.id,runId:entry.parentRunId+':'+job.id,conversationId:entry.conversationId,parentRunId:entry.parentRunId,...entry.requester?{requester:entry.requester}:{},title:job.label,state,finalText:null,errorMessage:null,...job.monitor?{monitor:true}:{},...job.note?{note:mask(job.note)}:{}},job);
  return true;
 }
 /** Before a restart: the jobs go on without this process (their records hand them to the next one). */
 release(){
  const entries=[...this.entries];
  for(const [job,entry] of entries){this.entries.delete(job);clearTimeout(entry.timer);entry.release();}
  return entries.length;
 }
 stop(conversationId?:string){for(const [key,e] of this.history)if(!conversationId||conversationId===e.conversationId)this.history.delete(key);let count=0;for(const [job,entry] of this.entries){if(conversationId&&entry.conversationId!==conversationId)continue;this.entries.delete(job);clearTimeout(entry.timer);entry.cancel();count++;}return count;}
}
