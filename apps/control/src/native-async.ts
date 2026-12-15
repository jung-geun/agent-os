import {randomBytes} from 'node:crypto';
import type {AgentTool,AgentToolResult} from '@earendil-works/pi-agent-core';
import {Type} from '@earendil-works/pi-ai';
import {z} from 'zod';
import type {NativeQuestion,NativeRequester} from '@agent-os/contracts/native-agent';

/*
 * Work that goes on while the agent does something else (NativeAgentService wires both into a run):
 *
 * - Questions that do not wait (`ask_user` with wait:false, the default of the main agent): the card goes out, the run continues and
 *   the answer is put into the run between its steps like a steered message ("[AgentOS] 질문 <id>에 답이 왔습니다"). A run that has
 *   ended gets the answer as its next message, as before. `ask_wait` blocks on open questions when the agent cannot go on without.
 *   Kept in memory per conversation (AsyncQuestions): after a restart an answer still arrives as the plain "질문: …\n답변: …" text.
 * - Background tool calls (`background:true` on the tools in `backgroundTools`): the call returns a job id at once and its result is
 *   put into the run between its steps when done; `jobs` lists, waits for and cancels them (BackgroundJobs, one per run). Jobs still
 *   running when the run ends are cancelled: nobody would read their result, and a command would outlive the run that owns it.
 */

export const asyncLimits={
 /** Questions of one conversation waiting for an answer at the same time. */openQuestions:5,
 /** Background jobs one run may have running at once, and start in all. */runningJobs:6,jobsPerRun:40,
 /** Characters of a finished job's result put into the run (the whole result: jobs wait). */jobResultChars:6000,
 /** Default and longest wait of ask_wait / jobs wait. */waitMs:120_000,maxWaitMs:600_000,
 /** An open question older than this no longer catches answers. */questionTtlMs:7*24*3600_000,
} as const;

/**
 * Tools that take `background:true`. The rule: a call that may take seconds or more (network, a process, a page) and that only reads
 * or is self-contained, so the next steps need not wait for it. Left out: file edits (their order matters and they are quick), the
 * agent's own state (todo_write, ask_user, spawn_agent, which is already in the background), settings, upgrades, worktrees and MCP
 * tools (unknown side effects).
 */
export const backgroundTools:ReadonlySet<string>=new Set(['exec','web_search','web_fetch','browser','session_search','memory_search','read_pdf']);

const shortId=(prefix:string)=>prefix+randomBytes(3).toString('hex');
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const oneLine=(value:string)=>value.replace(/\s+/g,' ').trim();
const textOf=(result:Pick<AgentToolResult<unknown>,'content'>|undefined)=>(result?.content??[]).flatMap(block=>block.type==='text'?[block.text]:block.type==='image'?['[image]']:[]).join('\n');
const seconds=(ms:number)=>ms<1000?ms+'ms':(ms/1000).toFixed(ms<10_000?1:0)+'초';

// ---- questions ----

export interface AsyncAsk {
 id:string;runId:string;sessionId:string;toolCallId:string;question:NativeQuestion;
 /** Who the run that asked works for: a `requester`/`private` question takes answers from them (and the console owner) only. */
 requester:NativeRequester|null;askedAt:number;state:'waiting'|'answered';answer?:string;
 /** ask_wait calls waiting for this one right now. */waiters:Set<(ask:AsyncAsk)=>void>;
}

/** The question an answer message names: the line "질문: …" that the cards, typed answers and poll/survey results start with. */
export function answeredQuestion(message:string):string|null{
 const line=/^(?:\[(?:투표|설문) 결과\] )?질문: (.+)$/m.exec(message.slice(0,2000))?.[1];
 return line?line.replace(/^(?:📊|📝)\s*/u,'').trim():null;
}

/**
 * Whether `by` may answer `ask` (the rule of the channel cards, discord-forms.ts): the console owner always; anyone when the question
 * is for everyone or when the run was not started by a chat user (web, automation); otherwise only the chat user the run works for.
 */
export function mayAnswer(ask:Pick<AsyncAsk,'question'|'requester'>,by:NativeRequester|null):boolean{
 // The audience default of native-ask.ts formAudience (not imported: native-ask.ts reads asyncLimits from here).
 const audience=ask.question.audience??(ask.question.kind==='poll'||ask.question.kind==='survey'?'everyone':'requester');
 if(by?.kind==='owner'||audience==='everyone')return true;
 const owner=ask.requester?.kind==='orchestrator'?ask.requester.on:ask.requester;
 if(!owner||owner.kind==='owner'||owner.kind==='automation')return true;
 return !!by&&by.kind===owner.kind&&'userId' in by&&by.userId===owner.userId;
}

/** Open questions per conversation (main session), in memory. */
export class AsyncQuestions {
 readonly #bySession=new Map<string,AsyncAsk[]>();
 /** Questions still waiting for an answer in a conversation, oldest first. */
 open(sessionId:string):AsyncAsk[]{
  // Answered questions are kept a while, so ask_wait can still return their answer; expired ones are dropped.
  const now=Date.now(),kept=(this.#bySession.get(sessionId)??[]).filter(ask=>now-ask.askedAt<asyncLimits.questionTtlMs&&(ask.state==='waiting'||now-ask.askedAt<24*3600_000)).slice(-50);
  if(kept.length)this.#bySession.set(sessionId,kept);else this.#bySession.delete(sessionId);
  return kept.filter(ask=>ask.state==='waiting');
 }
 get(sessionId:string,id:string){return (this.#bySession.get(sessionId)??[]).find(ask=>ask.id===id);}
 /** A new open question; the same question text already waiting is returned instead (one card, one match). Null when the limit is reached. */
 add(input:Omit<AsyncAsk,'id'|'askedAt'|'state'|'waiters'>):{ask:AsyncAsk;created:boolean}|null{
  const open=this.open(input.sessionId),same=open.find(ask=>ask.question.question.trim()===input.question.question.trim());
  if(same)return {ask:same,created:false};
  if(open.length>=asyncLimits.openQuestions)return null;
  const ask:AsyncAsk={...input,id:shortId('q-'),askedAt:Date.now(),state:'waiting',waiters:new Set()};
  this.#bySession.set(input.sessionId,[...this.#bySession.get(input.sessionId)??[],ask]);
  return {ask,created:true};
 }
 /** The open question an answer message is for, if any. */
 match(sessionId:string,message:string):AsyncAsk|undefined{
  const named=answeredQuestion(message);
  if(!named)return undefined;
  // Newest first: a question asked again later is the one being answered.
  return [...this.open(sessionId)].reverse().find(ask=>ask.question.question.trim()===named||oneLine(ask.question.question)===oneLine(named));
 }
 /** Records the answer and wakes ask_wait calls waiting for it; true when one took it (then nothing more is put into the run). */
 answer(ask:AsyncAsk,text:string):boolean{
  ask.state='answered';ask.answer=text;
  const waiters=[...ask.waiters];ask.waiters.clear();
  for(const wake of waiters)wake(ask);
  return waiters.length>0;
 }
 /** Waits until one of `asks` is answered, the time is up or `signal` aborts; resolves with the answered ones. */
 async wait(asks:readonly AsyncAsk[],timeoutMs:number,signal?:AbortSignal):Promise<AsyncAsk[]>{
  const answered=()=>asks.filter(ask=>ask.state==='answered');
  if(answered().length||!asks.length)return answered();
  await new Promise<void>(resolve=>{
   let timer:NodeJS.Timeout|undefined;
   const done=()=>{clearTimeout(timer);for(const ask of asks)ask.waiters.delete(wake);signal?.removeEventListener('abort',done);resolve();};
   const wake=()=>done();
   for(const ask of asks)ask.waiters.add(wake);
   timer=setTimeout(done,timeoutMs);timer.unref?.();
   if(signal?.aborted)return done();
   signal?.addEventListener('abort',done,{once:true});
  });
  return answered();
 }
 /** A run ended: its ask_wait calls stop waiting (the questions stay open for the next message). */
 release(runId:string){for(const list of this.#bySession.values())for(const ask of list)if(ask.runId===runId)ask.waiters.clear();}
}

/** What the agent reads when an answer arrives while it works (or with the message that starts the next run). */
export function answerNote(ask:AsyncAsk,message:string,current:boolean):string{
 return '[AgentOS] 질문 '+ask.id+'에 답이 왔습니다'+(current?'':' (이전 실행에서 기다리지 않고 보낸 질문: "'+clip(oneLine(ask.question.question),200)+'")')+':\n'+message;
}
export function refusedNote(ask:AsyncAsk):string{
 return '\n\n[AgentOS] 위 메시지는 질문 '+ask.id+'의 답 형식이지만, 보낸 사람은 이 질문에 답할 수 있는 사람(요청자)이 아니어서 답으로 받지 않았습니다. 질문은 계속 답을 기다립니다.';
}
/** The line a final answer ends with while questions of the run still wait. */
export function waitingLine(asks:readonly AsyncAsk[]):string{
 return '⏳ 답을 기다리는 질문 '+asks.length+'개: '+asks.map(ask=>'"'+clip(oneLine(ask.question.question),80)+'"').join(', ')+'. 답하면 이어서 진행합니다.';
}

export const askWaitDescription='Wait for answers to your ask_user questions (id or ids; default every open one). Returns at the first answer or after timeoutMs (default '+asyncLimits.waitMs+') with "no answer yet". Use it only when nothing else can be done without the answer; answers also arrive by themselves between steps.';
export const AskWaitInput=z.object({id:z.string().min(3).max(20).optional(),ids:z.array(z.string().min(3).max(20)).min(1).max(asyncLimits.openQuestions).optional(),timeoutMs:z.number().int().min(1000).max(asyncLimits.maxWaitMs).optional()}).strict();

// ---- background jobs ----

export type JobState='running'|'succeeded'|'failed'|'cancelled';
export interface BackgroundJob {
 id:string;tool:string;toolCallId:string;label:string;state:JobState;startedAt:number;finishedAt?:number;
 /** The whole result text, once finished. */text?:string;
 /** Whether the agent has its result (injected, or returned by jobs wait). */delivered:boolean;
 controller:AbortController;done:Promise<void>;
}
export interface JobsHost {
 /** Puts a finished job's result into the run between its steps; false when the run takes no more (it is ending). */
 deliver(job:BackgroundJob,text:string):boolean;
 /** Journals the job's state (`run.job`). */
 changed(job:BackgroundJob):void;
 /** The run's own signal: everything stops with the run. */
 signal:AbortSignal;
}
const JobsInput=z.object({action:z.enum(['list','wait','cancel']),id:z.string().min(3).max(20).optional(),ids:z.array(z.string().min(3).max(20)).min(1).max(asyncLimits.jobsPerRun).optional(),timeoutMs:z.number().int().min(1000).max(asyncLimits.maxWaitMs).optional(),any:z.boolean().optional()}).strict();
export const jobsDescription='Background jobs (calls made with background:true): action list; wait (id or ids, any:true for the first, timeoutMs, default '+asyncLimits.waitMs+') returns finished results; cancel. Results also arrive by themselves between steps; jobs still running when the run ends are cancelled.';

/** What a job is about, for lists and the injected result: the tool and its query, url, command or action. */
export function jobLabel(tool:string,args:unknown):string{
 const record=typeof args==='object'&&args!==null?args as Record<string,unknown>:{};
 const about=['query','url','command','action','path'].map(key=>record[key]).find((value):value is string=>typeof value==='string'&&value.trim().length>0);
 return tool+(about?' '+JSON.stringify(clip(oneLine(about),120)):'');
}

/** One run's background jobs. */
export class BackgroundJobs {
 readonly #jobs=new Map<string,BackgroundJob>();
 /** Jobs a `jobs wait` call waits for right now: their result is returned there instead of being put into the run. */
 readonly #waiting=new Set<string>();
 #closed=false;
 constructor(readonly host:JobsHost){}
 list():BackgroundJob[]{return [...this.#jobs.values()];}
 running():BackgroundJob[]{return this.list().filter(job=>job.state==='running');}
 /** The tool as the run gets it: with `background` in its parameters, and that call starting a job instead. */
 wrap(tool:AgentTool):AgentTool{
  const schema=(tool.parameters??{}) as Record<string,unknown>,properties=(schema.properties??{}) as Record<string,unknown>;
  const parameters={...schema,type:'object',properties:{...properties,background:{type:'boolean',description:'Run in the background: returns a job id now, the result arrives later (see jobs).'}}};
  return {...tool,parameters:Type.Unsafe<Record<string,unknown>>(parameters),
   execute:async(toolCallId,args,signal,onUpdate)=>{
    const {background,...rest}=(args??{}) as Record<string,unknown>;
    if(background!==true)return tool.execute(toolCallId,rest as never,signal,onUpdate);
    signal?.throwIfAborted();
    const job=this.start(tool,toolCallId,rest);
    return {content:[{type:'text',text:'Started background job '+job.id+' ('+job.label+'). Its result is put into your run between your steps when it finishes; meanwhile continue with work that does not need it. jobs action "wait" with id "'+job.id+'" waits for it, "cancel" stops it.'}],details:{job:job.id}};
   }};
 }
 start(tool:AgentTool,toolCallId:string,args:Record<string,unknown>):BackgroundJob{
  if(this.#closed)throw new Error('This run is ending; no background job can start now.');
  if(this.running().length>=asyncLimits.runningJobs)throw new Error('Too many background jobs are running ('+asyncLimits.runningJobs+'). Wait for one with jobs action "wait" (any:true) or cancel one first.');
  if(this.#jobs.size>=asyncLimits.jobsPerRun)throw new Error('This run already started '+asyncLimits.jobsPerRun+' background jobs; run further calls normally.');
  const controller=new AbortController(),signal=AbortSignal.any([controller.signal,this.host.signal]);
  const job:BackgroundJob={id:shortId('j-'),tool:tool.name,toolCallId,label:jobLabel(tool.name,args),state:'running',startedAt:Date.now(),delivered:false,controller,done:Promise.resolve()};
  this.#jobs.set(job.id,job);
  this.host.changed(job);
  job.done=(async()=>{
   let text:string,failed=false;
   try{
    const result=await tool.execute(toolCallId+':'+job.id,args as never,signal);
    text=textOf(result)||'(빈 결과)';failed=result.isError===true;
   }catch(error){text=error instanceof Error?error.message:String(error);failed=true;}
   if(job.state!=='running')return;
   job.state=signal.aborted?'cancelled':failed?'failed':'succeeded';job.finishedAt=Date.now();job.text=text;
   this.host.changed(job);
   if(job.state==='cancelled'||this.#waiting.has(job.id))return;
   if(this.host.deliver(job,this.#injected(job)))job.delivered=true;
  })();
  return job;
 }
 /** The message a finished job puts into the run. */
 #injected(job:BackgroundJob):string{
  const text=job.text??'',cut=text.length>asyncLimits.jobResultChars;
  return '[AgentOS] 백그라운드 작업 '+job.id+'('+job.label+') '+(job.state==='succeeded'?'완료':'실패')+' ('+seconds((job.finishedAt??Date.now())-job.startedAt)+'):\n'+(cut?text.slice(0,asyncLimits.jobResultChars)+'\n… (결과 '+text.length+'자 중 앞부분입니다. 전체는 jobs action "wait" id "'+job.id+'"로 받으세요.)':text);
 }
 #line(job:BackgroundJob){return job.id+'  '+job.state+'  '+job.label+'  ('+seconds((job.finishedAt??Date.now())-job.startedAt)+(job.state==='running'?' so far':'')+')';}
 #pick(input:{id?:string|undefined;ids?:string[]|undefined},fallback:()=>BackgroundJob[]):BackgroundJob[]{
  const ids=input.ids??(input.id?[input.id]:undefined);
  if(!ids)return fallback();
  return ids.map(id=>{const job=this.#jobs.get(id);if(!job)throw new Error('No background job '+id+' in this run. jobs action "list" shows them.');return job;});
 }
 async wait(input:{id?:string|undefined;ids?:string[]|undefined;timeoutMs?:number|undefined;any?:boolean|undefined},signal?:AbortSignal):Promise<string>{
  const jobs=this.#pick(input,()=>this.running());
  if(!jobs.length)return 'No background jobs are running.';
  const open=jobs.filter(job=>job.state==='running');
  for(const job of open)this.#waiting.add(job.id);
  try{
   if(open.length){
    const all=input.any?Promise.race(open.map(job=>job.done)):Promise.all(open.map(job=>job.done));
    let timer:NodeJS.Timeout|undefined;
    const aborted=new Promise<void>(resolve=>{signal?.addEventListener('abort',()=>resolve(),{once:true});});
    await Promise.race([all,new Promise<void>(resolve=>{timer=setTimeout(resolve,input.timeoutMs??asyncLimits.waitMs);timer.unref?.();}),aborted]);
    clearTimeout(timer);
   }
  }finally{for(const job of open)this.#waiting.delete(job.id);}
  signal?.throwIfAborted();
  const finished=jobs.filter(job=>job.state!=='running'),running=jobs.length-finished.length;
  // Finished while waited for: the result is here, so nothing more is put into the run for it.
  for(const job of finished)job.delivered=true;
  return (jobs.length>1?finished.length+'/'+jobs.length+' finished'+(running?'; '+running+' still running':'')+'\n\n':'')+jobs.map(job=>this.#line(job)+(job.state==='running'?'':'\n'+(job.text??''))).join('\n\n---\n\n');
 }
 cancel(input:{id?:string|undefined;ids?:string[]|undefined}):string{
  const jobs=this.#pick(input,()=>this.running()),stopped=jobs.filter(job=>this.#stop(job));
  return stopped.length?'Cancelled '+stopped.map(job=>job.id+' ('+job.label+')').join(', ')+'.':'Nothing to cancel: '+(jobs.length?'those jobs had already finished.':'no job is running.');
 }
 #stop(job:BackgroundJob):boolean{
  if(job.state!=='running')return false;
  job.state='cancelled';job.finishedAt=Date.now();job.delivered=true;
  job.controller.abort(new DOMException('Background job cancelled','AbortError'));
  this.host.changed(job);
  return true;
 }
 /** The run is ending: nothing new starts, and jobs still running are cancelled. Returns them. */
 close():BackgroundJob[]{
  this.#closed=true;
  return this.running().filter(job=>this.#stop(job));
 }
 /** The `jobs` tool of the run. */
 tool():AgentTool{
  return {name:'jobs',label:'jobs',description:jobsDescription,parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(JobsInput,{io:'input'})),executionMode:'parallel',replay:'never',
   execute:async(_id,args,signal)=>{
    signal?.throwIfAborted();
    const input=JobsInput.parse(args);
    const text=input.action==='list'?(this.#jobs.size?this.list().map(job=>this.#line(job)).join('\n'):'No background jobs in this run yet.'):input.action==='wait'?await this.wait(input,signal):this.cancel(input);
    return {content:[{type:'text',text}],details:null};
   }};
 }
}
