import type {NativeRequester} from '@agent-os/contracts/native-agent';
import type {BackgroundJob,BackgroundJobs} from './native-async.ts';
import type {WorkerResult} from './project-wake.ts';

// Only calls already admitted by the run's tool/permission guards. A wait_agent job is
// deliberately not retained: the child itself owns the wake after handoff.
const safe=new Set(['exec','web_search','web_fetch','browser','memory_search','session_search']);
export class DetachedJobs {
 private readonly entries=new Map<BackgroundJob,{conversationId:string;parentRunId:string;requester:NativeRequester;jobs:BackgroundJobs;timer:NodeJS.Timeout}>();
 // Keep bounded, masked results for a follow-up's jobs tool. Never retain its model, tools or run.
 private readonly history=new Map<string,{conversationId:string;requester:NativeRequester;job:BackgroundJob}>();
 get size(){return this.entries.size;}
 /** Whether the job `jobId` of the run `runId` still runs apart from its run. */
 has(runId:string,jobId:string){for(const [job,entry] of this.entries)if(entry.parentRunId===runId&&job.id===jobId)return true;return false;}
 /** The jobs still running apart from their run, with the conversation each belongs to. */
 open():{conversationId:string;parentRunId:string;job:BackgroundJob}[]{return [...this.entries].map(([job,entry])=>({conversationId:entry.conversationId,parentRunId:entry.parentRunId,job}));}
 visible(conversationId:string,requester:NativeRequester|null){
  const same=(e:{conversationId:string;requester:NativeRequester})=>e.conversationId===conversationId&&JSON.stringify(e.requester)===JSON.stringify(requester);
  return [...[...this.entries].filter(([,entry])=>same(entry)).map(([job])=>job),...[...this.history.values()].filter(same).map(e=>e.job)];
 }
 cancel(job:BackgroundJob){const e=this.entries.get(job);if(!e)return false;e.jobs.cancel({id:job.id});return true;}
 constructor(private readonly completed:(result:WorkerResult)=>void){}
 keep(job:BackgroundJob,jobs:BackgroundJobs,conversationId:string,parentRunId:string,requester:NativeRequester,limit:number,ms:number){
  if(!safe.has(job.tool)||this.entries.size>=limit)return false;
  const timer=setTimeout(()=>{this.finish(job,text=>text,'failed','분리 실행 시간 한도를 넘어서 멈췄습니다.');jobs.cancel({id:job.id});},ms);timer.unref();
  this.entries.set(job,{jobs,conversationId,parentRunId,requester,timer});job.detached=true;jobs.host.changed(job);return true;
 }
 finish(job:BackgroundJob,mask:(s:string)=>string,state=job.state,text=job.text??''){
  const entry=this.entries.get(job);if(!entry)return false;
  clearTimeout(entry.timer);this.entries.delete(job);
  job.text=mask(text).slice(0,6000);job.label=mask(job.label);
  if(this.history.size>=128)this.history.delete(this.history.keys().next().value!);
  this.history.set(entry.parentRunId+job.id,{conversationId:entry.conversationId,requester:entry.requester,job:{...job,state,done:Promise.resolve()}});
  if(state!=='cancelled'&&!job.waits)this.completed({jobId:job.id,runId:entry.parentRunId+':'+job.id,conversationId:entry.conversationId,parentRunId:entry.parentRunId,requester:entry.requester,title:job.label,state,finalText:null,errorMessage:null});
  return true;
 }
 stop(conversationId?:string){for(const [key,e] of this.history)if(!conversationId||conversationId===e.conversationId)this.history.delete(key);let count=0;for(const [job,entry] of this.entries){if(conversationId&&entry.conversationId!==conversationId)continue;this.entries.delete(job);clearTimeout(entry.timer);entry.jobs.cancel({id:job.id});count++;}return count;}
}
