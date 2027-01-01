import type {NativeActivityItem,NativeSessionActivity} from '@agent-os/contracts/session-activity';
import {waitInOutput} from '@agent-os/contracts/session-activity';
import {jobMarks,type AsyncAsk,type BackgroundJob} from './native-async.ts';
import {sessionBackground,type BackgroundSource} from './native-background.ts';
import {readOutput} from './native-job-process.ts';
import {plainLine} from './native-monitor.ts';
import {redactSecretText} from './secret-patterns.ts';

/*
 * What one conversation runs or waits for now, for the chat's 진행 상황 panel (docs/background-work.md). Nothing is kept for it: runs and
 * their steps come from the journal, jobs from their records (native_background_jobs, whose labels and output files are masked) and the
 * live objects, cards from the open questions, graphs and terminals from native-background.ts. Read-only: stopping goes through the
 * routes that were there (runs/:id/cancel, background/stop).
 */
export interface ActivitySource extends BackgroundSource {
 /** Jobs of the runs at work in this conversation and its sub-agents. */
 running:(conversationId:string)=>readonly {runId:string;job:BackgroundJob}[];
 /** Why a queued run has not started. */
 queued:(run:{id:string;sessionId:string;role:string})=>string|undefined;
 questions:(conversationId:string)=>readonly AsyncAsk[];
 /** Automation approvals asked from this conversation (kept by the scheduler, not among the questions). */
 approvals?:(conversationId:string)=>readonly {id:string;name:string}[];
}

export const activityLimits={runs:40,jobs:40,items:120,outputChars:1500,outputLines:12} as const;
const line=(value:unknown,max=300)=>{const flat=redactSecretText(String(value??'')).replace(/\s+/g,' ').trim();return flat.length>max?flat.slice(0,max-1)+'…':flat;};
const at=(value:unknown)=>{const time=value?Date.parse(String(value)):NaN;return Number.isFinite(time)?new Date(time).toISOString():null;};
const record=(raw:unknown):Record<string,unknown>=>{
 if(typeof raw==='string'){try{return record(JSON.parse(raw));}catch{return {};}}
 return raw&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:{};
};
const empty={waitsFor:null,step:null,output:null,runId:null,jobId:null,sessionId:null,host:null,stoppable:false,until:null,attach:null} as const;

/** The last lines of an output, as a screen would show them, masked. */
export function outputTail(text?:string|null):string|null{
 if(!text)return null;
 const lines=text.slice(-16_000).split('\n').map(plainLine).filter(part=>part.trim()).slice(-activityLimits.outputLines);
 // Masked before the cut, so the cut never leaves half a secret readable.
 const tail=redactSecretText(lines.join('\n'));
 return tail?tail.slice(-activityLimits.outputChars):null;
}

const admissions:Record<string,string>={
 'Waiting: another Control is admitting a local command':'다른 AgentOS 세대가 명령을 시작하는 중이라 기다립니다.',
 'Waiting: local CPU or memory pressure':'이 컴퓨터의 CPU·메모리에 여유가 생기기를 기다립니다.',
 'Waiting: local heavy-command slots occupied':'이 컴퓨터의 무거운 명령 자리가 비기를 기다립니다.',
};
/** Why a job waits: the local admission queue (exec-admission.ts), else what its own output says (a development computer's job slot). */
export function jobWait(job:{note?:string|undefined;queued?:boolean|undefined;output:string|null}):string|null{
 if(job.note&&Object.hasOwn(admissions,job.note))return admissions[job.note]!;
 return job.queued?admissions['Waiting: local heavy-command slots occupied']!:waitInOutput(job.output);
}

const waitingTools:Record<string,string>={wait_agent:'하위 에이전트가 끝나기를 기다립니다.',ask_user:'질문의 답을 기다립니다.',ask_wait:'질문의 답을 기다립니다.'};
/** The tool calls of a run that have started and not returned, newest first. Both reads go through native_events_run(run_id,type,seq). */
async function openCalls(source:ActivitySource,runId:string){
 const {sql}=source.db,[starts,results]=await Promise.all([
  sql`SELECT payload FROM native_events WHERE run_id=${runId} AND type='tool.start' ORDER BY seq DESC LIMIT 8`,
  sql`SELECT payload FROM native_events WHERE run_id=${runId} AND type='tool.result' ORDER BY seq DESC LIMIT 24`]);
 const ended=new Set(results.map(row=>String(record(row.payload).toolCallId)));
 return starts.map(row=>record(row.payload)).filter(call=>!ended.has(String(call.toolCallId)));
}
const aboutKeys=['command','query','path','url','action','task','title'];
export function stepText(call:Record<string,unknown>):string{
 const input=record(call.input),about=aboutKeys.map(key=>input[key]).find(value=>typeof value==='string'&&value.trim());
 return line(String(call.name??'도구')+(about?' · '+String(about):''),200);
}

export interface JobFacts {runId:string;jobId:string;tool:string;label:string;startedAt:string|null;host:string|null;output:string|null;waitsFor:string|null;until:string|null;monitor:boolean;stoppable:boolean}
/** Running background jobs: their records, with what this process knows of them. `wait_agent` is left out: the sub-agent itself is listed. */
export async function jobFacts(rows:readonly Record<string,unknown>[],live:ReadonlyMap<string,BackgroundJob>):Promise<JobFacts[]>{
 const seen=new Set<string>();
 const recorded=await Promise.all(rows.filter(row=>row.tool!=='wait_agent').map(async(row):Promise<JobFacts>=>{
  const runId=String(row.run_id),jobId=String(row.job_id),key=runId+':'+jobId,job=live.get(key),spec=record(row.spec);seen.add(key);
  const output=outputTail(job?.monitor?.tail||(typeof spec.dir==='string'?await readOutput(spec.dir):null));
  const command=typeof spec.command==='string'&&spec.command.trim()?spec.command:null;
  return {runId,jobId,tool:String(row.tool),label:(line(command??row.label,240)||String(row.tool))+jobMarks({recovered:Number(row.recovered)===1,reruns:Number(row.reruns)}),startedAt:at(row.started_at),
   host:typeof spec.host==='string'&&spec.host&&spec.host!=='local'?line(spec.host,200):null,output,waitsFor:jobWait({note:job?.note,queued:spec.queued===true,output}),
   until:job?.monitor?.until?new Date(job.monitor.until).toISOString():null,monitor:!!job?.monitor||record(row.args).monitor!=null,stoppable:!!job};
 }));
 // A job whose record is still being written.
 for(const [key,job] of live)if(!seen.has(key)&&job.state==='running'&&!job.released&&job.tool!=='wait_agent'){
  const output=outputTail(job.monitor?.tail);
  recorded.push({runId:key.slice(0,key.lastIndexOf(':')),jobId:job.id,tool:job.tool,label:line(job.label,240)||job.tool,startedAt:new Date(job.startedAt).toISOString(),host:null,output,waitsFor:jobWait({note:job.note,output}),
   until:job.monitor?.until?new Date(job.monitor.until).toISOString():null,monitor:!!job.monitor,stoppable:true});
 }
 return recorded;
}

export async function sessionActivity(source:ActivitySource,id:string,now=Date.now()):Promise<NativeSessionActivity>{
 const {sql}=source.db;
 const [runs,records,background,stuck]=await Promise.all([
  sql`SELECT r.id,r.session_id,r.role,r.state,r.created_at,r.started_at,s.title FROM native_runs r JOIN native_sessions s ON s.id=r.session_id
   WHERE r.state IN ('queued','running') AND (r.session_id=${id} OR s.parent_session_id=${id}) ORDER BY (r.session_id<>${id}),r.created_at LIMIT ${activityLimits.runs}`,
  sql`SELECT job_id,run_id,tool,label,args,spec,recovered,reruns,started_at FROM native_background_jobs WHERE state='running' AND (session_id=${id} OR conversation_id=${id}) ORDER BY started_at LIMIT ${activityLimits.jobs}`,
  sessionBackground(source,id),
  sql`SELECT id,stuck_reason FROM native_task_graphs WHERE session_id=${id} AND state='running' AND stuck_reason IS NOT NULL`]);
 const live=new Map<string,BackgroundJob>();
 for(const {runId,job} of source.running(id))live.set(runId+':'+job.id,job);
 for(const {conversationId,parentRunId,job} of source.jobs())if(conversationId===id)live.set(parentRunId+':'+job.id,job);
 const asks=source.questions(id),waited=new Set(asks.filter(ask=>ask.waiters.size>0||ask.askerRunId).map(ask=>ask.askerRunId??ask.runId)),stuckOf=new Map(stuck.map(row=>['graph:'+String(row.id),line(row.stuck_reason)]));
 const [works,jobs]=await Promise.all([Promise.all(runs.map(async(row):Promise<NativeActivityItem>=>{
  const runId=String(row.id),sessionId=String(row.session_id),own=sessionId===id,isQueued=row.state==='queued';
  const calls=isQueued?[]:await openCalls(source,runId);
  const waitCall=calls.find(call=>Object.hasOwn(waitingTools,String(call.name))||call.name==='jobs'&&record(call.input).action==='wait');
  // Another tool still at work beside a wait: the run is working.
  const only=waitCall&&calls.every(call=>call===waitCall||Object.hasOwn(waitingTools,String(call.name)));
  const waitsFor=isQueued?source.queued({id:runId,sessionId,role:String(row.role)})??'시작할 차례를 기다립니다.'
   :waited.has(runId)?'확인이나 질문의 답을 기다립니다.':only?waitingTools[String(waitCall.name)]??'백그라운드 작업이 끝나기를 기다립니다.':null;
  return {...empty,kind:own?'run':'agent',id:'run:'+runId,label:own?'이 대화의 실행':line(row.title,200)||'하위 에이전트',state:waitsFor?'waiting':'running',startedAt:at(row.started_at)??at(row.created_at),
   waitsFor:waitsFor&&line(waitsFor),step:isQueued?null:calls.length?stepText(calls[0]!):'모델이 답하는 중',runId,sessionId:own?null:sessionId,stoppable:true};
 })),jobFacts(records,live)]);
 const items:NativeActivityItem[]=[
  ...asks.map((ask):NativeActivityItem=>({...empty,kind:'card',id:'card:'+ask.id,label:line(ask.question.question)||'질문',state:'waiting',startedAt:new Date(ask.askedAt).toISOString(),waitsFor:ask.question.call?'실행해도 되는지 확인을 기다립니다.':'답을 기다립니다.'})),
  ...(source.approvals?.(id)??[]).map((card):NativeActivityItem=>({...empty,kind:'card',id:'card:'+card.id,label:line('자동화 승인: '+card.name),state:'waiting',startedAt:null,waitsFor:'자동화 승인을 기다립니다.'})),
  ...works,
  ...jobs.map((job):NativeActivityItem=>({...empty,kind:job.monitor?'monitor':'job',id:'job:'+job.runId+':'+job.jobId,label:job.label,state:job.waitsFor?'waiting':'running',startedAt:job.startedAt,waitsFor:job.waitsFor,output:job.output,runId:job.runId,jobId:job.jobId,host:job.host,stoppable:job.stoppable,until:job.until})),
  ...background.items.filter(item=>item.id.startsWith('graph:')).map((item):NativeActivityItem=>({...empty,kind:'graph',id:item.id,label:item.label,state:stuckOf.has(item.id)?'waiting':'running',startedAt:item.startedAt,waitsFor:stuckOf.get(item.id)??null})),
  ...background.items.filter(item=>item.kind==='terminal').map((item):NativeActivityItem=>({...empty,kind:'terminal',id:item.id,label:item.label,state:'running',startedAt:item.startedAt,attach:item.attach})),
 ];
 return {at:new Date(now).toISOString(),items:items.slice(0,activityLimits.items)};
}
