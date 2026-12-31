import {classifyFailure,failureFacts,recoveryCommand,type FailureFacts,type FailureRecovery} from './failure-recovery.ts';
import {maskDestinationText} from './content-destinations.ts';
import {randomBytes} from 'node:crypto';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import type {AgentToolResult} from '@earendil-works/pi-agent-core';
import type {NativeRequester,NativeRole} from '@agent-os/contracts/native-agent';
import type {Database} from '@agent-os/db';
import type {BackgroundJob,JobRecorder} from './native-async.ts';
import {execLink,groupLeft,JobReleased,readExit,readOutput,readPid,removeLeftover,runnerState,stopRunner,type ExecLink,type ExitRecord,type ProcessInfo} from './native-job-process.ts';
import {observeLocal} from './exec-observation.ts';
import {workerAdvice} from './exec-worker-advice.ts';
import {execWorkers} from './exec-load.ts';
import {trackLocalCommand} from './exec-admission.ts';
import {readRequester} from './native-requester.ts';

/*
 * Background jobs that survive Control (native_background_jobs). A job is recorded before its work starts (a foreground exec when
 * it is handed off) and again when it ends. The record is owned by one Control through a lease; after a restart, update, crash or
 * reboot the next Control takes it over:
 *  - an exec whose runner still works (Rust or Node, found by pid and the job's token) is watched again, and its result
 *    is delivered to the same conversation once;
 *  - work that is gone is run again only when that is safe (web_search, web_fetch, memory_search, wait_agent; exec only for fixed readers that
 *    opted into onRestart:"rerun"), at most `jobLimits.reruns` times, each recorded;
 *  - everything else is reported as interrupted, with the output kept so far, and the conversation decides.
 * Arguments and results are stored with secrets as placeholders.
 */

export const jobLimits={leaseMs:30_000,sweepMs:3_000,pollMs:500,reruns:3,resultChars:32_000,tailChars:4000,
 /** A job recorded without a process id this recently may still be starting. */startingMs:10_000,
 /** Records are removed this long after they were delivered; older undelivered ones are no longer announced. */keepMs:7*24*3600_000} as const;
/** Read-only or idempotent tools a lost job runs again on its own; exec needs both a fixed reader and onRestart:"rerun". */
export const rerunTools:ReadonlySet<string>=new Set(['web_search','web_fetch','memory_search','wait_agent']);

export type StoredJobState='running'|'succeeded'|'failed'|'cancelled'|'interrupted';
export interface JobSpec {queued?:boolean;token?:string;dir?:string;pid?:number;root?:string;cwd?:string;scope?:string;host?:string;command?:string;timeoutMs?:number;remove?:ProcessInfo['remove'];/** The stored arguments give back the call's exactly. */exact:boolean;/** A confirmation card let the call run. */confirmed?:boolean;role:NativeRole;parentId:string|null}
export interface JobRow {
 id:string;jobId:string;runId:string;sessionId:string;conversationId:string;tool:string;toolCallId:string;label:string;args:Record<string,unknown>;
 requester:NativeRequester|null;spec:JobSpec;onRestart:'report'|'rerun';state:StoredJobState;result:string|null;recovered:boolean;reruns:number;
 history:{at:string;why:string}[];owner:string|null;leaseUntil:string|null;deliveryKey:string|null;deliveredAt:string|null;startedAt:string;finishedAt:string|null;
}
/** Hands a finished or lost job to the conversation; see DurableHost.report. */
export interface JobDelivery {
 /** Takes the delivery for this process; false when it was delivered or another Control has it. */claim():Promise<boolean>;
 /** The idempotency key the message is about to be sent with. */keyed(key:string):Promise<void>;
 delivered():Promise<void>;
 /** It did not get there: tried again later. The key is kept: should it have arrived after all, it is not sent again. */lost():Promise<void>;
}
export interface DurableHost {
 db:Database;
 recovery?:FailureRecovery;
 /** Where job folders live (private state). */
 dir:string;
 /** Whether this process may take over jobs now (the active generation, not draining or closing). */
 active():boolean;
 /** Whether work may still be done, and a run started, for whom the job's run worked. */
 allowed(requester:NativeRequester):boolean;
 /** False when the conversation was deleted or archived. */
 conversationOpen(conversationId:string):Promise<boolean>;
 /** Whether the conversation already has the message of this key. */
 told(conversationId:string,key:string):Promise<boolean>;
 /** For a job on a development computer: aborted when its connection is switched off; throws when it is off already. */
 remoteSignal(row:JobRow):Promise<AbortSignal|undefined>;
 /** The tool call of a lost job, ready to run again, or why it cannot be. */
 prepare(row:JobRow):Promise<((signal:AbortSignal)=>Promise<AgentToolResult<unknown>>)|string>;
 mask(row:Pick<JobRow,'sessionId'>):Promise<{text(value:string):string;pairs():[string,string][]}>;
 /** A job taken over that runs again (watched process or re-run): it belongs to the conversation's jobs. */
 running(job:BackgroundJob,row:JobRow,control:{cancel():void;release():void}):void;
 /** The job ended (in this process or before it): tells the conversation, once. */
 report(job:BackgroundJob,row:JobRow,note:string,delivery:JobDelivery):Promise<void>;
 /** Journals the job's state as the run's `run.job`. */
 journal(job:BackgroundJob,row:JobRow,summary:string):Promise<void>;
 audit(type:string,payload:Record<string,unknown>):Promise<void>;
 onError(error:unknown):void;
}
export interface RecorderContext {
 runId:string;sessionId:string;parentId:string|null;role:NativeRole;
 conversationId():Promise<string>;
 /** Whom the run works for; null: nothing of it goes on after a restart. */
 requester():NativeRequester|null;
 /** Whether a confirmation card let this call run (that answer was for one execution). */
 confirmed(toolCallId:string):boolean;
 /** The run is being stopped for a restart or update, not by the user or its own limits. */
 releasing():boolean;
 /** Control was told to stop: how a command ends from now on may be the shutdown's doing. */
 exiting():boolean;
 /** Secrets as placeholders; `source`: the call's own arguments, so a value written in them is hidden wherever it shows. */
 mask(value:string,source:string):string;
 pairs(source:string):[string,string][];
 /** Whether the masked arguments give the original back (secret placeholders the conversation can restore). */
 exact(original:Record<string,unknown>,stored:Record<string,unknown>):boolean;
}

const iso=(ms:number)=>new Date(ms).toISOString();
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const tailOf=(value:string,max:number)=>value.length>max?'[…]\n'+value.slice(-max):value;
const textOf=(result:Pick<AgentToolResult<unknown>,'content'>)=>result.content.flatMap(block=>block.type==='text'?[block.text]:block.type==='image'?['[image]']:[]).join('\n');
const parse=<T>(value:unknown,fallback:T):T=>{if(typeof value!=='string')return (value??fallback) as T;try{return JSON.parse(value) as T;}catch{return fallback;}};
const nullable=(value:unknown)=>value===null||value===undefined?null:String(value);
const processAlive=(owner:string)=>{const pid=Number(owner.split(':')[0]);try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
const token=()=>randomBytes(12).toString('hex');
const mapStrings=(value:unknown,fn:(text:string)=>string):unknown=>typeof value==='string'?fn(value):Array.isArray(value)?value.map(item=>mapStrings(item,fn)):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,mapStrings(item,fn)])):value;

function rowOf(raw:Record<string,unknown>):JobRow{
 return {id:String(raw.id),jobId:String(raw.job_id),runId:String(raw.run_id),sessionId:String(raw.session_id),conversationId:String(raw.conversation_id),tool:String(raw.tool),toolCallId:String(raw.tool_call_id),label:String(raw.label),
  args:parse(raw.args,{}),requester:readRequester(raw.requester),spec:parse(raw.spec,{exact:false,role:'main',parentId:null} as JobSpec),onRestart:raw.on_restart==='rerun'?'rerun':'report',
  state:String(raw.state) as StoredJobState,result:nullable(raw.result),recovered:Number(raw.recovered)===1,reruns:Number(raw.reruns),history:parse(raw.history,[]),owner:nullable(raw.owner),leaseUntil:nullable(raw.lease_until),
  deliveryKey:nullable(raw.delivery_key),deliveredAt:nullable(raw.delivered_at),startedAt:String(raw.started_at),finishedAt:nullable(raw.finished_at)};
}

/** A monitor does not go on after a restart: its lines would have a gap nobody sees. */
const monitorCut='AgentOS가 다시 시작되어 모니터를 멈췄습니다. 이어서 지켜보지 않습니다. 계속 보려면 모니터를 다시 시작하세요.';
interface Held {row:JobRow;job:BackgroundJob;cancel():void;release():void}

export class DurableJobs {
 /** This process as an owner of records: its pid says whether it still lives. */
 readonly instance=process.pid+':'+randomBytes(6).toString('hex');
 /** Jobs taken over that run here. */
 readonly #held=new Map<string,Held>();
 /** Writes of one record, in order. */
 readonly #writes=new Map<string,Promise<unknown>>();
 #timer:NodeJS.Timeout|undefined;
 #sweeping:Promise<void>|null=null;
 #beating:Promise<void>|null=null;
 #started=false;
 #closed=false;
 /** When the last pass began. */
 #passed:number|undefined;
 constructor(private readonly host:DurableHost,private readonly options:{leaseMs?:number;sweepMs?:number;pollMs?:number;startingMs?:number}={}){}
 private get sql(){return this.host.db.sql;}
 private get until(){return iso(Date.now()+(this.options.leaseMs??jobLimits.leaseMs));}

 /** Keeps this process's leases alive; taking over starts with `recover`. */
 start(){
  if(this.#timer||this.#closed)return;
  this.#timer=setInterval(()=>{
   // On its own: a pass that takes long (a development computer that does not answer) must not let the leases run out.
   void this.beat().catch(error=>this.host.onError(error));
   void this.sweep().catch(error=>this.host.onError(error));
  },this.options.sweepMs??jobLimits.sweepMs);
  this.#timer.unref?.();
 }
 /** Takes over what no living Control holds, now and from then on (NativeAgentService.recoverJobs). */
 async recover(){
  const first=!this.#started;this.#started=true;this.start();
  if(first)await this.prune().catch(error=>this.host.onError(error));
  await this.#sweeping;await this.sweep();
 }
 sweep():Promise<void>{return this.#sweeping??=this.pass().finally(()=>{this.#sweeping=null;});}
 private async pass(){
  if(this.#closed)return;
  const began=Date.now(),slept=this.#passed!==undefined&&began-this.#passed>(this.options.leaseMs??jobLimits.leaseMs);
  this.#passed=began;
  await this.beat();
  // After a sleep (or a stall) longer than a lease, the other Controls' leases ran out while they could not renew them: they get one
  // pass to do so before anything of a living one is taken over.
  if(slept||!this.#started||!this.host.active())return;
  const rows=await this.sql`SELECT * FROM native_background_jobs WHERE (state='running' OR delivered_at IS NULL) AND (owner IS NULL OR owner<>${this.instance}) ORDER BY started_at`;
  const now=iso(Date.now());
  for(const row of rows.map(rowOf)){
   if(this.#closed||!this.host.active())return;
   if(row.owner!==null&&processAlive(row.owner)&&(row.leaseUntil??'')>now)continue;
   if(row.state==='running'&&row.tool==='exec'&&row.spec.pid===undefined&&Date.parse(row.startedAt)>Date.now()-(this.options.startingMs??jobLimits.startingMs)&&!(row.spec.dir&&await readPid(row.spec.dir)))continue;
   if(!await this.take(row))continue;
   await this.takeOver(row).catch(error=>this.failed(row.id,error));
  }
 }
 /**
  * Looking after a record failed (a locked database, a file that cannot be read): it is given up, so a later pass, here or in
  * another Control, tries again. Kept, it would stay this process's for ever and nothing would be said of it.
  */
 private async failed(id:string,error:unknown){
  this.host.onError(error);
  this.#held.delete(id);
  await this.sql`UPDATE native_background_jobs SET owner=NULL,lease_until=NULL WHERE id=${id} AND owner=${this.instance} AND delivered_at IS NULL`.catch(failure=>this.host.onError(failure));
 }
 /** Ownership by lease: of two Controls that look at a record, one gets it. */
 async take(row:Pick<JobRow,'id'|'owner'|'leaseUntil'>):Promise<boolean>{
  const taken=row.owner===null
   ?await this.sql`UPDATE native_background_jobs SET owner=${this.instance},lease_until=${this.until} WHERE id=${row.id} AND owner IS NULL RETURNING id`
   :await this.sql`UPDATE native_background_jobs SET owner=${this.instance},lease_until=${this.until} WHERE id=${row.id} AND owner=${row.owner} AND lease_until=${row.leaseUntil} RETURNING id`;
  return taken.length>0;
 }
 private beat():Promise<void>{return this.#beating??=this.heartbeat().finally(()=>{this.#beating=null;});}
 private async heartbeat(){
  await this.sql`UPDATE native_background_jobs SET lease_until=${this.until} WHERE owner=${this.instance} AND (state='running' OR delivered_at IS NULL)`;
  if(!this.#held.size)return;
  // Cancelled from elsewhere, or taken by another Control after this one's lease ran out: stop looking after it here.
  const rows=await this.sql`SELECT id,state,owner FROM native_background_jobs WHERE id IN ${this.host.db.sql([...this.#held.keys()])}`;
  for(const row of rows){
   const held=this.#held.get(String(row.id));
   if(!held)continue;
   if(row.state==='cancelled')held.cancel();
   else if(row.owner!==this.instance)held.release();
  }
 }

 // ---- jobs of runs working here ----

 recorder(context:RecorderContext):JobRecorder{
  // Leases are renewed from the first job on, also before (or without) a takeover.
  this.start();
  const attempted=new Set<string>();
  const links=new WeakMap<ExecLink,{info?:ProcessInfo;saved?:(info:ProcessInfo)=>void}>(),ids=new WeakMap<BackgroundJob,string>(),specs=new Map<string,JobSpec>(),sources=new Map<string,string>();
  const write=(job:BackgroundJob,change:(id:string)=>Promise<unknown>)=>{const id=ids.get(job);return id?this.write(id,()=>change(id)):Promise.resolve();};
  return {
   releasing:()=>context.releasing()&&context.requester()!==null,
   exiting:context.exiting,
   link:keep=>{
    const state:{info?:ProcessInfo;saved?:(info:ProcessInfo)=>void}={},key=token();
    const link:ExecLink={identity:{sessionId:context.sessionId,runId:context.runId,mask:cmd=>context.mask(cmd,cmd)},token:key,dir:join(this.host.dir,key),keep,mask:input=>context.pairs(input),releasing:()=>false,started:info=>{state.info=info;state.saved?.(info);}};
    links.set(link,state);return link;
   },
   open:async(job,args,link)=>{
    if(link?.identity)link.identity.jobId=job.id;
    const id=context.runId+':'+job.id,state=link?links.get(link):undefined;
    const source=Object.values(args).filter(value=>typeof value==='string').join('\n'),mask=(value:string)=>context.mask(value,source);
    sources.set(id,source);
    const stored=mapStrings(args,mask) as Record<string,unknown>;
    const spec:JobSpec={exact:context.exact(args,stored),...context.confirmed(job.toolCallId)?{confirmed:true}:{},role:context.role,parentId:context.parentId,...link?{token:link.token,dir:link.dir}:{}};
    const processSpec=(info:ProcessInfo):JobSpec=>({...spec,pid:info.pid,command:mask(info.command),timeoutMs:info.timeoutMs,...info.root?{root:info.root}:{},...info.cwd?{cwd:info.cwd}:{},...info.scope?{scope:info.scope}:{},...info.host?{host:info.host}:{},...info.remove?{remove:info.remove}:{}});
    specs.set(id,state?.info?processSpec(state.info):spec);
    const requester=context.requester();
    await this.write(id,async()=>{
     await this.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,requester,spec,on_restart,state,owner,lease_until,started_at)
      VALUES(${id},${job.id},${context.runId},${context.sessionId},${await context.conversationId()},${job.tool},${job.toolCallId},${mask(job.label)},${JSON.stringify(stored)},${requester?JSON.stringify(requester):null},${JSON.stringify(specs.get(id))},${args.onRestart==='rerun'?'rerun':'report'},'running',${this.instance},${this.until},${iso(job.startedAt)})`;
    });
    ids.set(job,id);job.record=id;
    if(state)state.saved=info=>{specs.set(id,processSpec(info));void this.write(id,()=>this.sql`UPDATE native_background_jobs SET spec=${JSON.stringify(specs.get(id))} WHERE id=${id} AND owner=${this.instance}`).catch(error=>this.host.onError(error));};
    if(link?.keep)link.queueState=this.queueTransition(id,spec);
   },
   retry:async(job,attempt,facts)=>{
    const id=ids.get(job),failure=classifyFailure(facts);
    // Only tools already on the read-only list. Never replay exec or a call approved once.
    if(!id||!failure?.transient||!rerunTools.has(job.tool)||job.tool==='wait_agent'||!this.host.active()||context.exiting())return false;
    const [record]=await this.sql`SELECT * FROM native_background_jobs WHERE id=${id} AND owner=${this.instance} AND state='running'`;
    if(!record)return false;
    const row=rowOf(record);
    if(!row.requester||!this.host.allowed(row.requester)||row.spec.confirmed||!row.spec.exact||!await this.host.conversationOpen(row.conversationId))return false;
    if(attempt===0){
     this.observeFailure(row,failure.kind,facts,job.reruns??0);
     return true;
    }
    // Re-check present-day permissions and approval hooks, then account for the attempt in the same row.
    if(!this.host.active()||context.exiting()||row.reruns>=jobLimits.reruns)return false;
    const call=await this.host.prepare(row);
    if(typeof call!=='function'||!this.host.active()||context.exiting())return false;
    const history=[...row.history,{at:iso(Date.now()),why:'복구 재시도 '+attempt+' · '+failure.kind}];
    const mine=await this.sql`UPDATE native_background_jobs SET history=${JSON.stringify(history)},reruns=reruns+1 WHERE id=${id} AND owner=${this.instance} AND state='running' AND reruns=${row.reruns} RETURNING id`;
    if(!mine.length)return false;
    attempted.add(id);job.reruns=row.reruns+1;return call;
   },
   ended:(job,facts)=>{
    const state:StoredJobState=job.state,text=job.text===undefined?null:clip(context.mask(job.text,sources.get(ids.get(job)??'')??''),jobLimits.resultChars),at=iso(job.finishedAt??Date.now());
    void write(job,async id=>{
     const mine=await this.sql`UPDATE native_background_jobs SET state=${state},result=${text},finished_at=${at},delivered_at=${state==='cancelled'?at:null} WHERE id=${id} AND owner=${this.instance} AND state='running' RETURNING id`;
     if(mine.length&&this.host.recovery){
      const [saved]=await this.sql`SELECT * FROM native_background_jobs WHERE id=${id}`;
      if(saved){
       const row=rowOf(saved),failure=state==='failed'?classifyFailure(facts??{text}):undefined;
       if(failure){
        await this.appendRecovery(id,'실패 분류 · '+failure.kind);
        this.observeFailure(row,failure.kind,facts??{text},row.reruns,job);
       }else if(state==='succeeded'&&attempted.has(id))this.host.recovery.recovered(this.failureKey(row));
      }
      attempted.delete(id);
     }
     // Another Control has the record now: what the runner left in the folder is its to read.
     const dir=specs.get(id)?.dir;if(mine.length&&dir)await rm(dir,{recursive:true,force:true});
    }).catch(error=>this.host.onError(error));
   },
   read:job=>{void write(job,id=>this.sql`UPDATE native_background_jobs SET delivered_at=${iso(Date.now())} WHERE id=${id} AND delivered_at IS NULL AND state<>'running'`).catch(error=>this.host.onError(error));},
   release:job=>{void write(job,id=>this.sql`UPDATE native_background_jobs SET owner=NULL,lease_until=NULL WHERE id=${id} AND owner=${this.instance} AND state='running'`).catch(error=>this.host.onError(error));},
  };
 }
 private failureKey(row:JobRow){return 'job:'+row.conversationId+':'+row.tool;}
 private async appendRecovery(id:string,why:string){
  const entry=JSON.stringify({at:iso(Date.now()),why});
  await this.sql`UPDATE native_background_jobs SET history=json_insert(history,'$[#]',json(${entry})) WHERE id=${id}`;
 }
 private observeFailure(row:JobRow,kind:NonNullable<ReturnType<typeof classifyFailure>>['kind'],facts:FailureFacts,attempt:number,job?:BackgroundJob){
  if(!row.requester||!this.host.allowed(row.requester))return;
  this.host.recovery?.observe(this.failureKey(row),{source:'job',kind,attempt,exitCode:facts.exitCode??undefined,
   // No command arguments, output data or secrets are sent from arbitrary conversations.
   text:maskDestinationText(row.tool).slice(0,80)},text=>{
   const diagnosis=maskDestinationText(text).slice(0,1800);
   void this.appendRecovery(row.id,'읽기 전용 진단 · '+diagnosis).then(()=>{if(job)return this.journal({...job,diagnosis},row,'');}).catch(error=>this.host.onError(error));
  });
 }
 /** No PID is not proof of non-execution. Only this fenced marker, cleared before launch,
  * permits a first start without the caller opting into reruns. Never launch after losing ownership. */
 private queueTransition(id:string,spec:JobSpec):NonNullable<ExecLink['queueState']>{
  return (root,scope,waiting)=>this.write(id,async()=>{
   if(waiting){spec.queued=true;spec.root=root;spec.scope=scope;}else delete spec.queued;
   const rows=await this.sql`UPDATE native_background_jobs SET spec=${JSON.stringify(spec)} WHERE id=${id} AND owner=${this.instance} AND state='running' RETURNING id`;
   if(!rows.length)throw new JobReleased();
  });
 }
 private write(id:string,change:()=>Promise<unknown>):Promise<void>{
  const next=(this.#writes.get(id)??Promise.resolve()).catch(()=>undefined).then(change).then(()=>undefined);
  this.#writes.set(id,next);
  void next.catch(()=>undefined).finally(()=>{if(this.#writes.get(id)===next)this.#writes.delete(id);});
  return next;
 }
 /** A `jobs wait` returned its result: nothing more is announced for it. */
 read(id:string){void this.write(id,()=>this.sql`UPDATE native_background_jobs SET delivered_at=${iso(Date.now())} WHERE id=${id} AND delivered_at IS NULL AND state<>'running'`).catch(error=>this.host.onError(error));}
 /** Waits for the writes asked for so far. */
 async flush(){await Promise.allSettled([...this.#writes.values()]);}
 /**
  * A run ended. `seen`: its own jobs that finished while it worked. A run that ran to its end has read or been told of them; after
  * a run a restart cut off they are announced again.
  */
 async runEnded(runId:string,cutOff:boolean,seen:readonly string[]){
  await this.flush();
  if(cutOff)await this.sql`UPDATE native_background_jobs SET owner=NULL,lease_until=NULL WHERE run_id=${runId} AND owner=${this.instance} AND state<>'running' AND delivered_at IS NULL`;
  else if(seen.length)await this.sql`UPDATE native_background_jobs SET delivered_at=${iso(Date.now())} WHERE id IN ${this.host.db.sql(seen.map(id=>runId+':'+id))} AND state<>'running' AND delivered_at IS NULL`;
 }
 /** The delivery of a job this process holds (a job detached from its run that finished here). */
 delivery(id:string):JobDelivery{
  return {
   claim:async()=>{await this.#writes.get(id)?.catch(()=>undefined);return (await this.sql`UPDATE native_background_jobs SET owner=${this.instance},lease_until=${this.until} WHERE id=${id} AND delivered_at IS NULL AND (owner=${this.instance} OR owner IS NULL) RETURNING id`).length>0;},
   keyed:async key=>{await this.sql`UPDATE native_background_jobs SET delivery_key=${key} WHERE id=${id}`;},
   delivered:async()=>{await this.sql`UPDATE native_background_jobs SET delivered_at=${iso(Date.now())} WHERE id=${id} AND delivered_at IS NULL`;},
   lost:async()=>{await this.sql`UPDATE native_background_jobs SET owner=NULL,lease_until=NULL WHERE id=${id} AND owner=${this.instance} AND delivered_at IS NULL`;},
  };
 }

 // ---- taking over ----

 private jobOf(row:JobRow,controller=new AbortController()):BackgroundJob{
  return {id:row.jobId,record:row.id,tool:row.tool,toolCallId:row.toolCallId,label:row.label,state:row.state==='interrupted'?'failed':row.state,startedAt:Date.parse(row.startedAt),delivered:false,recovered:true,
   ...row.state==='interrupted'?{interrupted:true}:{},...row.reruns?{reruns:row.reruns}:{},...row.finishedAt?{finishedAt:Date.parse(row.finishedAt)}:{},...row.result!==null?{text:row.result}:{},controller,done:Promise.resolve()};
 }
 private async report(job:BackgroundJob,row:JobRow,note:string){
  const delivery=this.delivery(row.id);
  await this.host.report(job,row,note,delivery).catch(async error=>{this.host.onError(error);await delivery.lost();});
 }
 /** The journal line is for the screens: without it the job still goes on and is delivered. */
 private journal(job:BackgroundJob,row:JobRow,summary:string){return this.host.journal(job,row,summary).catch(error=>this.host.onError(error));}
 private async drop(row:JobRow){
  const at=iso(Date.now());
  await this.sql`UPDATE native_background_jobs SET state=CASE WHEN state='running' THEN 'cancelled' ELSE state END,finished_at=coalesce(finished_at,${at}),delivered_at=${at} WHERE id=${row.id} AND delivered_at IS NULL`;
  if(row.spec.pid!==undefined&&row.spec.token)await stopRunner(row.spec.pid,row.spec.token,row.spec.remove);
  if(row.spec.dir)await rm(row.spec.dir,{recursive:true,force:true});
 }
 private async takeOver(row:JobRow){
  if(!await this.host.conversationOpen(row.conversationId))return this.drop(row);
  if(Date.parse(row.startedAt)<Date.now()-jobLimits.keepMs)return this.drop(row);
  if(row.state!=='running'){
   // Sent, but not marked so before the last Control stopped.
   if(row.deliveryKey&&await this.host.told(row.conversationId,row.deliveryKey)){await this.delivery(row.id).delivered();return;}
   // The vault may have learned a new secret since the other Control recorded this result.
   const mask=await this.host.mask(row);
   const safe={...row,label:mask.text(row.label),result:row.result===null?null:mask.text(row.result)};
   return this.report(this.jobOf(safe),safe,safe.result??'');
  }
  await this.sql`UPDATE native_background_jobs SET recovered=1 WHERE id=${row.id}`;
  row.recovered=true;
  const allowed=!!row.requester&&this.host.allowed(row.requester),monitor=!!row.args.monitor;
  const pid=row.spec.pid??(row.spec.dir?await readPid(row.spec.dir):null)??undefined;
  if(pid!==undefined&&row.spec.dir&&row.spec.token){
   row.spec.pid=pid;
   const exit=await readExit(row.spec.dir);
   if(exit)return this.exited(row,this.jobOf(row),exit);
   const running=await runnerState(pid,row.spec.token);
   // Neither adopted nor given up: the record is let go and looked at again.
   if(running===null)throw new Error('The process of background job '+row.jobId+' cannot be looked up');
   if(running){
    // A command that was admitted goes on, whatever its requester may do now (a running command is not stopped for a demotion either,
    // and channel lists may not be loaded yet). A guest's or member's (no requester kept) stops, as at a restart.
    if(row.requester&&!monitor)return this.watch(row);
    await stopRunner(pid,row.spec.token,row.spec.remove);
    return this.interrupted(row,this.jobOf(row),monitor?monitorCut:'이 작업을 이어받을 수 없는 요청자의 작업이라 멈췄습니다.');
   }
   // It may have ended between the two looks.
   const last=await readExit(row.spec.dir);
   if(last)return this.exited(row,this.jobOf(row),last);
   if(groupLeft(pid,Date.parse(row.startedAt)))return this.interrupted(row,this.jobOf(row),'관리 프로세스는 사라졌지만 명령의 프로세스가 아직 남아 있을 수 있습니다(프로세스 그룹 '+pid+'). 다시 실행하기 전에 확인하세요.');
  }
  if(monitor)return this.interrupted(row,this.jobOf(row),monitorCut);
  return this.gone(row,this.jobOf(row),allowed);
 }
 /** The work is gone: again when safe, else interrupted (`cut`: what is known of how it ended). */
 private async gone(row:JobRow,job:BackgroundJob,allowed:boolean,cut=''){
  // Its container does not end with the local processes: not left running, least of all beside a second run.
  if(row.spec.remove)await removeLeftover(row.spec.remove);
  if(row.spec.confirmed)return this.interrupted(row,job,'확인 카드를 거쳐 실행한 호출은 그 답으로 다시 실행하지 않습니다.');
  const safe=row.tool==='exec'?(row.spec.queued===true||row.onRestart==='rerun'&&!!recoveryCommand(String(row.args.command??'')))&&!row.spec.host&&!!row.spec.root:rerunTools.has(row.tool);
  if(!safe)return this.interrupted(row,job,cut);
  if(!allowed)return this.interrupted(row,job,'이 요청자의 작업은 자동으로 다시 실행하지 않습니다.');
  if(!row.spec.exact)return this.interrupted(row,job,'저장된 인자로 원래 호출을 되살릴 수 없어 다시 실행하지 않았습니다.');
  if(!row.spec.queued&&row.reruns>=jobLimits.reruns)return this.interrupted(row,job,'이미 '+row.reruns+'번 다시 실행해 더 하지 않습니다.');
  return this.rerun(row);
 }
 private async rerun(row:JobRow){
  const call=await this.host.prepare(row).catch(error=>error instanceof Error?error.message:String(error));
  if(typeof call==='string')return this.interrupted(row,this.jobOf(row),call);
  const queued=row.spec.queued===true,why=queued?'시작하지 않은 로컬 명령을 대기열에 복구':'재시작으로 끊겨 다시 실행';
  const old=row.spec.dir,key=token();
  const spec:JobSpec={...row.spec,token:key,dir:join(this.host.dir,key)};delete spec.pid;
  const reruns=row.reruns+(queued?0:1),history=queued?row.history:[...row.history,{at:iso(Date.now()),why}],startedAt=queued?row.startedAt:iso(Date.now());
  // Recorded before it starts, and only by the owner: the count bounds the re-runs even when this Control dies at once.
  const mine=await this.sql`UPDATE native_background_jobs SET reruns=${reruns},history=${JSON.stringify(history)},spec=${JSON.stringify(spec)},started_at=${startedAt} WHERE id=${row.id} AND owner=${this.instance} AND state='running' AND reruns=${row.reruns} RETURNING id`;
  if(!mine.length)return;
  const output=old?await readOutput(old):'';
  if(old)await rm(old,{recursive:true,force:true});
  row={...row,spec,reruns,history,startedAt};
  await this.host.audit(queued?'native_agent.job_requeued':'native_agent.job_rerun',{jobId:row.jobId,runId:row.runId,tool:row.tool,attempt:reruns});
  const mask=await this.host.mask(row),controller=new AbortController(),job=this.jobOf(row,controller);
  let released=false;
  const link:ExecLink={queueState:this.queueTransition(row.id,spec),admission:reason=>{job.note=reason;},identity:{sessionId:row.sessionId,runId:row.runId,jobId:row.jobId,mask:cmd=>mask.text(cmd)},token:key,dir:spec.dir!,keep:true,mask:()=>mask.pairs(),releasing:()=>released,started:info=>{
   row.spec={...row.spec,pid:info.pid,command:mask.text(info.command),timeoutMs:info.timeoutMs,...info.root?{root:info.root}:{},...info.cwd?{cwd:info.cwd}:{},...info.scope?{scope:info.scope}:{},...info.remove?{remove:info.remove}:{}};
   void this.write(row.id,()=>this.sql`UPDATE native_background_jobs SET spec=${JSON.stringify(row.spec)} WHERE id=${row.id} AND owner=${this.instance}`).catch(error=>this.host.onError(error));
  }};
  this.hold(row,job,()=>controller.abort(new DOMException('Background job cancelled','AbortError')),()=>{released=true;controller.abort(new JobReleased());});
  job.done=(async()=>{
   // Masked again: what became known as a secret after that run started is not in its runner's list.
   await this.journal(job,row,output?'이전 실행 출력:\n'+tailOf(mask.text(output),300):why);
   let text:string,failed=false,facts:FailureFacts|undefined;
   try{const result=await execLink.run(link,()=>call(controller.signal));text=textOf(result)||'(빈 결과)';const details=result.details as {exitCode?:number;timedOut?:boolean}|null;facts={text,exitCode:details?.exitCode,detail:details?.timedOut?'timeout':undefined};failed=result.isError===true||details?.timedOut===true||!!details?.exitCode;}
   catch(error){facts=failureFacts(error);text=error instanceof Error?error.message:String(error);failed=true;}
   if(released||controller.signal.aborted)return;
   await this.end(row,job,failed?'failed':'succeeded',mask.text(text),'',facts);
  })().catch(error=>this.failed(row.id,error));
 }
 /** A runner that survived: watched until it records how the command ended, or disappears. */
 private async watch(row:JobRow){
  const controller=new AbortController(),job=this.jobOf(row,controller),{pid,token:key,dir,remove}=row.spec as Required<Pick<JobSpec,'pid'|'token'|'dir'>>&JobSpec;
  // A connection switched off ends its commands, also the ones of before the restart.
  let remote:AbortSignal|undefined;
  if(row.spec.host){
   try{remote=await this.host.remoteSignal(row);}
   catch(error){await stopRunner(pid,key,remove);return this.interrupted(row,job,'개발 컴퓨터 '+row.spec.host+' 연결을 쓸 수 없어 멈췄습니다: '+(error instanceof Error?error.message:String(error)));}
  }
  // runnerState verified this PID/token before watch(). Never infer a conversation from ps.
  const mask=row.spec.host?null:await this.host.mask(row);
  const observation=mask?observeLocal({identity:{sessionId:row.sessionId,runId:row.runId,jobId:row.jobId,mask:text=>mask.text(text)}},row.spec.command??'exec'):undefined;
  observation?.started(pid);
  const untrack=mask?trackLocalCommand(pid):undefined;
  let released=false,cancelled=false,wake=()=>{};
  this.hold(row,job,()=>{cancelled=true;void stopRunner(pid,key,remove).then(()=>rm(dir,{recursive:true,force:true})).catch(error=>this.host.onError(error));wake();},()=>{released=true;wake();});
  controller.signal.addEventListener('abort',()=>{if(!released&&!cancelled)this.#held.get(row.id)?.cancel();},{once:true});
  // The runner stops the command; how it ended is read like any other exit.
  remote?.addEventListener('abort',()=>{if(!released&&!cancelled)void stopRunner(pid,key,remove).catch(error=>this.host.onError(error));},{once:true});
  job.done=(async()=>{
   await this.journal(job,row,'재시작 뒤 실행 중인 프로세스를 이어받았습니다.');
   const initialPoll=this.options.pollMs??jobLimits.pollMs;
   let interval=initialPoll,nextIdentityCheck=performance.now()+20*initialPoll;
   while(!released&&!cancelled){
    await new Promise<void>(resolve=>{const timer=setTimeout(resolve,interval);timer.unref?.();wake=()=>{clearTimeout(timer);resolve();};});
    if(released||cancelled)return;
    let exit=await readExit(dir);
    // Keep the PID identity check on its original wall-clock cadence as polling backs off.
    const now=performance.now(),verify=now>=nextIdentityCheck;
    if(verify)nextIdentityCheck=now+20*initialPoll;
    const alive=!exit&&(verify?await runnerState(pid,key)!==false:pidExists(pid));
    if(this.options.pollMs===undefined)interval=Math.min(interval*2,2000);
    if(!exit&&!alive)exit=await readExit(dir);
    if(released||cancelled)return;
    // Stopped from here (the connection was switched off): that is how it ended, not an interruption.
    if(exit)return this.exited(row,job,remote?.aborted?{...exit,cutOff:false}:exit);
    if(!alive){
     if(groupLeft(pid,Date.parse(row.startedAt)))return this.interrupted(row,job,'관리 프로세스가 사라졌습니다. 명령의 프로세스가 아직 남아 있을 수 있습니다(프로세스 그룹 '+pid+').');
     this.#held.delete(row.id);
     return this.gone(row,job,!!row.requester&&this.host.allowed(row.requester));
    }
   }
  })().catch(error=>this.failed(row.id,error)).finally(()=>{observation?.close();untrack?.();});
 }
 private hold(row:JobRow,job:BackgroundJob,cancel:()=>void,release:()=>void){
  const held:Held={row,job,
   cancel:()=>{if(!this.#held.delete(row.id))return;cancel();const at=iso(Date.now());job.state='cancelled';job.finishedAt=Date.now();
    void this.write(row.id,()=>this.sql`UPDATE native_background_jobs SET state='cancelled',finished_at=${at},delivered_at=${at} WHERE id=${row.id} AND delivered_at IS NULL`).catch(error=>this.host.onError(error));
    void this.journal(job,row,'');},
   release:()=>{if(!this.#held.delete(row.id))return;release();void this.write(row.id,()=>this.sql`UPDATE native_background_jobs SET owner=NULL,lease_until=NULL WHERE id=${row.id} AND owner=${this.instance} AND state='running'`).catch(error=>this.host.onError(error));}};
  this.#held.set(row.id,held);
  this.host.running(job,row,{cancel:held.cancel,release:held.release});
 }
 private async exited(row:JobRow,job:BackgroundJob,exit:ExitRecord){
  if(exit.cutOff){
   this.#held.delete(row.id);
   const {pid,token:key}=row.spec;
   // Something of it that ignored the signal may still run (the runner itself is gone): not a second copy beside it.
   if(pid!==undefined&&key&&await runnerState(pid,key)===false&&groupLeft(pid,Date.parse(row.startedAt)))
    return this.interrupted(row,job,'명령은 종료 신호를 받았지만 프로세스가 아직 남아 있을 수 있습니다(프로세스 그룹 '+pid+'). 다시 실행하기 전에 확인하세요.');
   return this.gone(row,job,!!row.requester&&this.host.allowed(row.requester),'명령이 종료 신호를 받아 끝났습니다(컴퓨터 종료 등).');
  }
  const output=await readOutput(row.spec.dir!),failed=exit.timedOut||exit.code!==0;
  const status=exit.timedOut?'timed out after '+row.spec.timeoutMs+' ms':exit.signal?'killed by '+exit.signal:'exit code '+exit.code;
  const mask=await this.host.mask(row);
  await this.end(row,job,failed?'failed':'succeeded',mask.text('$ '+(row.spec.command??'').slice(0,300)+'\n'+tailOf(output,jobLimits.resultChars-600)+(row.spec.host?'':workerAdvice(row.spec.command??'',row.spec.remove?Math.min(2,execWorkers()):undefined))+'\n['+status+'; recovered after a restart]'),'',{detail:exit.timedOut?'timeout':'exit_code',exitCode:exit.code,text:output});
 }
 private async interrupted(row:JobRow,job:BackgroundJob,why:string){
  const output=row.spec.dir?await readOutput(row.spec.dir):'';
  const text=['재시작으로 중단되었습니다. 결과가 없으며 자동으로 다시 실행하지 않았습니다.',why,output.trim()?'마지막 출력:\n'+tailOf(output,jobLimits.tailChars):'남은 출력 없음'].filter(Boolean).join('\n');
  // Masked once more: what became known as a secret after the command started is not in the runner's list.
  const masked=(await this.host.mask(row)).text(text);
  await this.end(row,job,'interrupted',masked,masked);
 }
 private async end(row:JobRow,job:BackgroundJob,state:Exclude<StoredJobState,'running'|'cancelled'>,text:string,note:string,facts?:FailureFacts){
  const at=iso(Date.now()),result=clip(text,jobLimits.resultChars);
  await this.#writes.get(row.id)?.catch(()=>undefined);
  // Conditional on ownership: a Control whose lease was taken writes nothing and says nothing.
  const mine=await this.sql`UPDATE native_background_jobs SET state=${state},result=${result},finished_at=${at} WHERE id=${row.id} AND owner=${this.instance} AND state='running' RETURNING id`;
  this.#held.delete(row.id);
  if(!mine.length)return;
  job.state=state==='interrupted'?'failed':state;if(state==='interrupted')job.interrupted=true;job.finishedAt=Date.now();job.text=result;
  if(state==='failed'&&this.host.recovery){
   const failure=classifyFailure(facts??{text:result});
   if(failure){job.failure=failure.kind;await this.appendRecovery(row.id,'실패 분류 · '+failure.kind);this.observeFailure(row,failure.kind,facts??{text:result},row.reruns,job);}
  }else if(state==='succeeded'&&row.reruns)this.host.recovery?.recovered(this.failureKey(row));
  await this.journal(job,row,result);
  await this.report(job,{...row,state,result,finishedAt:at},note||tailOf(result,1200));
  if(row.spec.dir)await rm(row.spec.dir,{recursive:true,force:true});
 }

 // ---- stopping ----

 /**
  * The owner stopped, archived or deleted a conversation (or everything): its jobs end wherever they are. Jobs of a run that works
  * here (`live`) stop with that run.
  */
 async cancel(conversationId?:string,live:(runId:string)=>boolean=()=>false){
  for(const held of [...this.#held.values()])if(!conversationId||held.row.conversationId===conversationId||held.row.sessionId===conversationId)held.cancel();
  await this.flush();
  const rows=conversationId
   ?await this.sql`SELECT * FROM native_background_jobs WHERE delivered_at IS NULL AND (conversation_id=${conversationId} OR session_id=${conversationId})`
   :await this.sql`SELECT * FROM native_background_jobs WHERE delivered_at IS NULL`;
  for(const row of rows.map(rowOf))if(!live(row.runId))await this.drop(row).catch(error=>this.host.onError(error));
 }
 /** Explicit cancellation of a run also fences its detached work, including unclaimed records. */
 async cancelRun(runId:string){
  for(const held of [...this.#held.values()])if(held.row.runId===runId)held.cancel();
  await this.flush();
  const rows=await this.sql`SELECT * FROM native_background_jobs WHERE run_id=${runId} AND delivered_at IS NULL`;
  for(const row of rows.map(rowOf))await this.drop(row);
 }
 /** Before a restart: jobs taken over are left running for the next Control. */
 async release(){
  for(const held of [...this.#held.values()])held.release();
  await this.flush();
 }
 async close(){
  this.#closed=true;clearInterval(this.#timer);this.#timer=undefined;
  await this.#sweeping?.catch(()=>undefined);
  await this.#beating?.catch(()=>undefined);
  await this.release();
 }
 /** A job taken over and working here. */
 holds(runId:string,jobId:string){return this.#held.has(runId+':'+jobId);}
 get size(){return this.#held.size;}
 async rows():Promise<JobRow[]>{return (await this.sql`SELECT * FROM native_background_jobs ORDER BY started_at`).map(rowOf);}
 private async prune(){
  const before=iso(Date.now()-jobLimits.keepMs);
  const rows=await this.sql`DELETE FROM native_background_jobs WHERE delivered_at IS NOT NULL AND delivered_at<${before} AND state<>'running' RETURNING spec`;
  for(const row of rows){const dir=parse<JobSpec>(row.spec,{exact:false,role:'main',parentId:null}).dir;if(dir)await rm(dir,{recursive:true,force:true});}
 }
}
const pidExists=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
