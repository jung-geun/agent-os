import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {AppError} from '@agent-os/contracts';
import {NativeEffort,NativeTier,NativeTodoList,type NativeAccepted,type NativeEventType,type NativeRequester,type NativeRole,type NativeRunState} from '@agent-os/contracts/native-agent';
import {NativeResumeAccepted,isResumeWork} from '@agent-os/contracts/native-resume';
import type {Database} from '@agent-os/db';
import {findModel,type RouterConnection} from './native-model-router.ts';

/*
 * Resuming a session: a conversation (main session) or a sub-agent (sub-session) whose newest run ended interrupted, failed,
 * cancelled or at a checkpoint question gets a continuation run in the SAME session. It starts from the session's saved transcript
 * (sub-agents' transcripts are saved since this feature; an older sub-agent without one gets its recorded steps instead) with a note
 * saying how the previous run ended, plus the requester's note.
 *
 * - A conversation is continued by queuing a message (the usual run path), keyed so a repeated request starts nothing new.
 * - A sub-agent whose parent run is still working is attached to that parent again (wait_agent and the finish notice work as for
 *   any child, and the parent is told). With its parent finished it runs on its own in its sub-session, and when it ends its result
 *   is posted to the conversation: into the run working there (as a steered message), else as a recorded notice (a finished run
 *   without a model call) that the next run of the conversation also reads.
 * - The main agent continues its own sub-agents with the resume_agent tool: those are attached to the calling run.
 */

/** The part of a running agent run this module needs (NativeAgentService's ActiveRun). */
export interface ResumeRun {id:string;sessionId:string;parentId:string|null;role:NativeRole;children:Set<string>;agent?:{steer(message:AgentMessage):void}|undefined;closing:boolean;cancelled:boolean;suspending?:boolean|undefined;done:Promise<void>}
export interface ResumeBinding {connectionId:string;model:string}
interface Identity {id:string;sessionId:string;parentId:string|null;role:NativeRole}
/** What NativeAgentService lends this module. */
export interface ResumeHost {
 db:Database;
 /** Generation mode: the generation that runs what this module starts (native_runs.owner_generation), else null. */
 generationId?:string|null;
 active:ReadonlyMap<string,ResumeRun>;
 limits:{maxActiveAgents:number;maxChildrenPerRun:number};
 /** Command runs (answered without the model) being answered now: they are 'running' rows but no agent work. */
 commandRun(runId:string):boolean;
 /**
  * Why no work can start for this conversation now (agent off, no model, maintenance, an upgrade restart), or null. `reopen`: somebody
  * asked for this continuation, so admission that an ended maintenance left closed is opened first when they may do that.
  */
 refusal(mainSessionId:string,reopen?:{requester:NativeRequester|null}):Promise<string|null>;
 /** Queues the continuation of `fromRunId`; who it works for follows that run when a manager asked (see native-requester.ts). */
 enqueue(sessionId:string,prompt:string,key:string,sender:string|undefined,requester:NativeRequester|null,fromRunId:string):Promise<NativeAccepted>;
 /** Hands a message to the conversation's working run (recorded as `run.steered`); false when no run can take it. */
 steer(sessionId:string,message:string,key:string,sender:string,requester:NativeRequester|null):Promise<boolean>;
 /** `requester`: who resumes it; the run policy counts them besides the parent (docs/guest-safety.md §3.2). */
 launchChild(identity:Identity,prompt:string,binding:ResumeBinding|undefined,options:{quiet?:boolean;detachedUntil?:number;effort?:NativeEffort;tier?:NativeTier;requester?:NativeRequester|null}):ResumeRun;
 emit(run:Identity,type:NativeEventType,payload:Record<string,unknown>):Promise<unknown>;
 /** Records a run as succeeded with `text` (tells listeners and waiters). */
 finish(run:Identity,text:string):Promise<void>;
 binding(sessionId:string):Promise<ResumeBinding|null>;
 connections():Promise<RouterConnection[]>;
 hasTranscript(sessionId:string):Promise<boolean>;
 /** A chat channel (Discord) follows a run that continues work in its conversation. */
 announce(item:{runId:string;sessionId:string;fromRunId:string;channel:string|null;externalRef:string|null;at:number;notice:string}):void;
 onError(error:unknown):void;
 /** A conversation whose sub-agents report on their own when they run without a parent (a project's: it wakes its orchestrator). */
 ownsReport?(mainSessionId:string):boolean;
 /** A project's worker limit when it is reached now (another worker would be one too many), else null. */
 workerRoom?(mainSessionId:string):number|null;
}

const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const line=(value:string)=>value.replace(/\s+/g,' ').trim();
const nullable=(value:unknown)=>value===null||value===undefined?null:String(value);
const json=(value:unknown):Record<string,unknown>=>{
 let raw=value;
 if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{return {};}}
 return typeof raw==='object'&&raw!==null&&!Array.isArray(raw)?raw as Record<string,unknown>:{};
};
const open=(state:unknown)=>state==='queued'||state==='running';
/** Notices of resumed sub-agents kept for the next run of a conversation, at most this many characters together. */
const noteLimit=6000,contextLimit=12000;
export const ResumeAgentInput=z.object({runId:z.uuid().optional(),sessionId:z.uuid().optional(),note:z.string().trim().max(2000).optional()}).strict().refine(input=>(input.runId===undefined)!==(input.sessionId===undefined),{message:'Give runId or sessionId, not both.'});
export const resumeAgentDescription='Continue a child agent of this conversation that was interrupted, failed or cancelled, in its own sub-session on the same model (runId of any of its runs, or its sessionId; note adds an instruction). Returns the new runId for wait_agent.';

/** The words the continuation note uses for how a run ended, or null when it finished normally (nothing to continue). */
export function endedAs(row:Record<string,unknown>,question:boolean):string|null{
 const state=String(row.state),code=nullable(row.error_code),message=nullable(row.error_message);
 if(state==='interrupted')return code==='time_limit'?'중단(시간 한도)':code==='upgrade_suspended'?(message?.startsWith('AgentOS 재시작으로')?'중단(AgentOS 재시작)':'중단(AgentOS 업그레이드 재시작)'):code==='restart_interrupted'?'중단(Control 재시작)':'중단';
 if(state==='failed')return '실패('+clip(line(message??code??'원인 미상'),200)+')';
 if(state==='cancelled')return '취소';
 if(state==='succeeded'&&question)return '확인 대기';
 return null;
}
/** The system note a continuation run starts from, with the requester's note. */
/** The system note a finished sub-agent continues from when the owner gives it more to do from its own chat thread (`followUp`). */
export function followUpPrompt(note:string){
 return '[AgentOS] 이전 실행은 끝났지만 사용자가 이 하위 에이전트의 채팅 게시물에서 새 지시를 보냈습니다. 대화 기록의 이전 작업을 이어받아 아래 지시를 수행하세요.\n\n사용자 지시: '+clip(note.trim(),8000);
}
export function resumePrompt(status:string,note?:string){
 return '[AgentOS] 이전 실행이 '+status+(status.startsWith('중단')?'으로':'로')+' 끝났습니다. 대화 기록의 마지막 상태(할 일 목록, 마지막 도구 결과)를 확인하고 이어서 끝내세요. 끝나지 않았을 수 있는 명령은 다시 확인하세요.'+(note?.trim()?'\n\n소유자 메모: '+note.trim():'');
}
const staleRun=()=>new AppError('conflict','그 뒤에 다른 실행이 생겼습니다. 현재 대화를 확인하세요.',409);
const stateWords:Record<string,string>={succeeded:'끝났습니다',failed:'실패했습니다',cancelled:'취소되었습니다',interrupted:'중단되었습니다'};

export class NativeResume {
 /** One resume at a time per session, so a double press waits for the first and then finds its run. */
 private readonly serial=new Map<string,Promise<unknown>>();
 /** Per conversation: results of sub-agents that ended on their own, for the next run of the conversation. */
 private readonly notes=new Map<string,string[]>();
 constructor(private readonly host:ResumeHost){}

 /** Notices waiting for the next run of a conversation, as a note to append to its prompt (taken once). */
 takeNotes(sessionId:string):string{
  const items=this.notes.get(sessionId);
  if(!items?.length)return '';
  this.notes.delete(sessionId);
  return '\n\n'+clip(items.join('\n\n'),noteLimit);
 }

 /**
  * Continues `sessionId` (a conversation or a sub-agent's sub-session). `attach` is the main run that resumes one of its own
  * sub-agents (resume_agent); `sender` names a chat-channel requester. 409 while the session works, or when its newest run finished.
  */
 async resume(sessionId:string,input:{note?:string|undefined;requester:NativeRequester|null;idempotencyKey?:string|undefined;sender?:string|undefined;expectedRunId?:string|undefined;/** The owner chose an open todo item: a run that ended normally continues too. */unfinishedTodo?:boolean|undefined;attach?:ResumeRun|undefined;/** A sub-agent that finished normally continues too, with `note` as its new instruction (its chat thread, discord-forum.ts). */followUp?:boolean|undefined;/** A forced restart (NativeAgentService.resumeAfterRestart): the queued continuation of the stopped parent run becomes its parent, so that run's wait_agent and list_agents reach it. */adopt?:string|undefined;detachedUntil?:number;/** Asked by a person (button, `/resume`, `/continue`), never by AgentOS itself: see ResumeHost.refusal. */reopen?:boolean;board?:{parentRunId:string;claim:(sql:Database['sql'])=>Promise<boolean>}}):Promise<NativeResumeAccepted>{
  const id=z.uuid().parse(sessionId);
  const before=this.serial.get(id)??Promise.resolve();
  const mine=before.catch(()=>undefined).then(()=>this.resumeNow(id,input));
  const settled=mine.catch(()=>undefined);
  this.serial.set(id,settled);
  try{return await mine;}finally{if(this.serial.get(id)===settled)this.serial.delete(id);}
 }

 private async resumeNow(sessionId:string,input:Parameters<NativeResume['resume']>[1]):Promise<NativeResumeAccepted>{
  const [session]=await this.host.db.sql`SELECT id,title,channel,external_ref,parent_session_id FROM native_sessions WHERE id=${sessionId}`;
  if(!session)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
  const parentSession=nullable(session.parent_session_id);
  if(input.attach&&parentSession!==input.attach.sessionId)throw new AppError('forbidden','이 대화의 하위 에이전트만 이어서 실행할 수 있습니다.',403);
  return parentSession===null?this.resumeMain(session,input):this.resumeChild(session,parentSession,input);
 }

 private async question(runId:string){
  const [event]=await this.host.db.sql`SELECT payload FROM native_events WHERE run_id=${runId} AND type='run.finished' ORDER BY seq DESC LIMIT 1`;
  return typeof json(event?.payload).question==='string';
 }

 /** Newest real work, even when command answers or notices filled the recent history window. */
 async latestMainWork(sessionId:string){
  const db=this.host.db;
  for(let offset=0;;offset+=50){
   const rows=await db.sql`SELECT id,state,prompt,error_code,error_message,idempotency_key FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL AND prompt<>'' AND idempotency_key NOT LIKE 'resume-notice:%' ORDER BY created_at DESC,rowid DESC LIMIT 50 OFFSET ${offset}`;
   const latest=rows.find(row=>!this.host.commandRun(String(row.id))&&isResumeWork(String(row.prompt)));
   if(latest||rows.length<50)return latest;
  }
 }

 private async resumeMain(session:Record<string,unknown>,input:Parameters<NativeResume['resume']>[1]):Promise<NativeResumeAccepted>{
  const sessionId=String(session.id),db=this.host.db;
  const reply=(row:Record<string,unknown>,created:boolean,text:string)=>NativeResumeAccepted.parse({runId:String(row.id),sessionId,state:row.state,created,kind:'main',attached:false,text});
  const asked=input.idempotencyKey?'resume:'+input.idempotencyKey:null;
  if(asked){
   const [prior]=await db.sql`SELECT id,state FROM native_runs WHERE session_id=${sessionId} AND idempotency_key=${asked} AND rewound_at IS NULL`;
   if(prior)return reply(prior,false,'이미 이어서 진행하고 있습니다.');
  }
  const latest=await this.latestMainWork(sessionId);
  if(input.expectedRunId&&latest?.id!==input.expectedRunId)throw staleRun();
  // A second press without a key finds the continuation the first one started.
  if(latest&&open(latest.state)&&!asked&&String(latest.idempotency_key??'').startsWith('resume:'))return reply(latest,false,'이미 이어서 진행하고 있습니다.');
  const busy=await db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL AND state IN ('queued','running')`;
  if(busy.some(row=>!this.host.commandRun(String(row.id))))throw new AppError('session_busy','이 대화에서 작업이 진행 중이거나 대기 중입니다. 끝난 뒤 이어서 진행하세요.',409);
  if(!latest)throw new AppError('nothing_to_resume','이 대화에는 이어서 진행할 실행이 없습니다.',409);
  const status=endedAs(latest,await this.question(String(latest.id)))??(input.unfinishedTodo?'남은 작업 있음':null);
  if(!status)throw new AppError('nothing_to_resume','마지막 실행이 정상적으로 끝나 이어서 할 작업이 없습니다. 이어서 할 일은 새 메시지로 보내세요.',409);
  const refusal=await this.host.refusal(sessionId,input.reopen?{requester:input.requester}:undefined);
  if(refusal)throw new AppError('native_agent_blocked',refusal,409);
  const accepted=await this.host.enqueue(sessionId,resumePrompt(status,input.note),asked??'resume:'+String(latest.id),input.sender,input.requester,String(latest.id));
  if(session.channel!=='console'&&typeof session.external_ref==='string'&&!accepted.steered)this.host.announce({runId:accepted.runId,sessionId,fromRunId:String(latest.id),channel:String(session.channel),externalRef:session.external_ref,at:Date.now(),notice:'↩️ 멈췄던 작업을 이어서 진행합니다.'});
  return NativeResumeAccepted.parse({runId:accepted.runId,sessionId,state:accepted.state,created:true,kind:'main',attached:false,text:'↩️ 이전 실행('+status+')을 이어서 진행합니다.'});
 }

 private async resumeChild(session:Record<string,unknown>,mainSessionId:string,input:Parameters<NativeResume['resume']>[1]):Promise<NativeResumeAccepted>{
  const sessionId=String(session.id),db=this.host.db,title=clip(String(session.title??'하위 에이전트'),80);
  const rows=await db.sql`SELECT id,state,role,prompt,model,parent_run_id,error_code,error_message FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at DESC,rowid DESC LIMIT 20`;
  const latest=rows[0];
  if(!latest)throw new AppError('nothing_to_resume','이 하위 세션에는 이어서 진행할 실행이 없습니다.',409);
  const keyed=async(key:string)=>{
   const [row]=await db.sql`SELECT r.id,r.state,r.parent_run_id FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.session_id=${sessionId} AND e.type='run.queued' AND json_extract(e.payload,'$.resumeKey')=${key} LIMIT 1`;
   return row;
  };
  const reply=(row:Record<string,unknown>,created:boolean,text:string)=>NativeResumeAccepted.parse({runId:String(row.id),sessionId,state:row.state,created,kind:'child',attached:this.host.active.has(nullable(row.parent_run_id)??'')&&this.host.active.has(String(row.id)),text});
  const asked=input.idempotencyKey?'key:'+input.idempotencyKey:null;
  const prior=asked?await keyed(asked):undefined;
  if(prior)return reply(prior,false,'이미 이어서 실행하고 있습니다.');
  if(open(latest.state)){
   const [resumed]=await db.sql`SELECT payload FROM native_events WHERE run_id=${String(latest.id)} AND type='run.queued' AND json_extract(payload,'$.resumeKey') IS NOT NULL LIMIT 1`;
   if(resumed&&!asked)return reply(latest,false,'이미 이어서 실행하고 있습니다.');
   throw new AppError('session_busy','이 하위 에이전트는 아직 작업 중입니다. 끝난 뒤 이어서 실행하세요.',409);
  }
  const ended=endedAs(latest,await this.question(String(latest.id))),followUp=!ended&&input.followUp===true&&!!input.note?.trim();
  if(input.expectedRunId&&latest.id!==input.expectedRunId)throw staleRun();
  const status=ended??(followUp?'완료':null);
  if(!status)throw new AppError('nothing_to_resume','이 하위 에이전트는 이미 작업을 끝냈습니다. 더 할 일은 상위 세션에서 지시하세요.',409);
  const refusal=await this.host.refusal(mainSessionId,input.reopen?{requester:input.requester}:undefined);
  if(refusal)throw new AppError('native_agent_blocked',refusal,409);
  const active=this.host.active;
  if(active.size>=this.host.limits.maxActiveAgents)throw new AppError('capacity_exceeded','동시에 실행 중인 에이전트가 너무 많습니다. 끝나는 것을 기다린 뒤 다시 시도하세요.',409);
  // The run it reports to: the main run resuming it (resume_agent), else its own parent when that still works.
  const original=active.get(nullable(latest.parent_run_id)??'');
  const usable=(run:ResumeRun|undefined):run is ResumeRun=>!!run&&run.role==='main'&&!!run.agent&&!run.closing&&!run.cancelled&&!run.suspending;
  const parent=input.board?undefined:input.attach??(usable(original)?original:undefined);
  if(parent&&!usable(parent))throw new AppError('native_agent_blocked','상위 실행이 끝나는 중이라 하위 에이전트를 붙일 수 없습니다.',409);
  if(parent&&[...parent.children].filter(child=>active.has(child)).length>=this.host.limits.maxChildrenPerRun)throw new AppError('capacity_exceeded','이 실행은 하위 에이전트를 동시에 최대 '+this.host.limits.maxChildrenPerRun+'개까지 돌릴 수 있습니다.',409);
  const full=this.host.workerRoom?.(mainSessionId)??null;
  if(full!==null)throw new AppError('capacity_exceeded','이 프로젝트는 작업자(하위 에이전트)를 동시에 '+full+'개까지 돌릴 수 있습니다. 끝나는 것을 기다린 뒤 다시 시도하세요.',409);
  const choice=await this.childChoice(String(latest.id),nullable(latest.model),mainSessionId);
  const context=await this.host.hasTranscript(sessionId)?'':await this.rebuilt(sessionId);
  const prompt=(input.board?input.note??'':followUp?followUpPrompt(input.note!):resumePrompt(status,input.note))+context;
  const id=randomUUID(),role=String(latest.role) as NativeRole,parentId=input.board?.parentRunId??parent?.id??input.adopt??String(latest.parent_run_id),now=new Date().toISOString();
  const created=await db.tx(async sql=>{
   if(input.board){
    const [current]=await sql`SELECT id FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at DESC,rowid DESC LIMIT 1`;
    if(current?.id!==latest.id||!await input.board.claim(sql))return false;
   }
   await sql`INSERT INTO native_runs(owner_generation,id,session_id,parent_run_id,role,prompt,prompt_hash,state,model,started_at) VALUES(${this.host.generationId??null},${id},${sessionId},${parentId},${role},${prompt},${createHash('sha256').update(prompt).digest('hex')},'running',${choice.binding?.model??null},${now})`;
   await sql`UPDATE native_sessions SET updated_at=${now} WHERE id=${sessionId}`;
   await sql`UPDATE native_sessions SET updated_at=${now} WHERE id=${mainSessionId}`;
   return true;
  });
  if(!created)throw new AppError('board_wake_skipped','이미 처리했거나 깨울 수 없는 멘션입니다.',409);
  const identity={id,sessionId,parentId,role};
  // Recorded before it starts, so a repeated request (same key) finds it.
  await this.host.emit(identity,'run.queued',{position:0,resumeKey:asked??'run:'+String(latest.id),resumedFrom:String(latest.id),...input.requester?{requester:input.requester}:{}});
  if(parent)parent.children.add(id);
  let child:ResumeRun;
  try{child=this.host.launchChild(identity,prompt,choice.binding,{...input.board?{quiet:true}:{},...input.detachedUntil?{detachedUntil:input.detachedUntil}:{},...choice.effort?{effort:choice.effort}:{},...choice.tier?{tier:choice.tier}:{},...input.requester?{requester:input.requester}:{}});}
  catch(error){parent?.children.delete(id);throw error;}
  if(parent&&!input.attach)parent.agent?.steer({role:'user',content:[{type:'text',text:`[AgentOS] 소유자가 하위 에이전트 "${title}"(${String(latest.id)}, ${status})을(를) 이어서 실행합니다. 새 runId: ${id}. 끝나면 알려 드리며, 결과는 wait_agent로 받으세요.`}],timestamp:Date.now(),agyNotice:true} as Parameters<NonNullable<typeof parent.agent>['steer']>[0]);
  // A project's worker reports through its conversation's wake instead (NativeAgentService.workerDone, step O2).
  // An adopted child reports to its new parent while that run works (its finish notice); otherwise to the conversation as usual.
  if(!input.board&&!parent&&!input.detachedUntil&&!this.host.ownsReport?.(mainSessionId))void child.done.then(()=>input.adopt&&this.host.active.has(input.adopt)?undefined:this.report(identity,mainSessionId,title,input.requester)).catch(error=>this.host.onError(error));
  return NativeResumeAccepted.parse({runId:id,sessionId,state:'running',created:true,kind:'child',attached:!!parent,text:'↩️ 하위 에이전트 "'+title+'"을(를) 이어서 실행합니다'+(parent?' (상위 실행에 다시 연결됨)':this.host.ownsReport?.(mainSessionId)?' (상위 실행이 끝나 따로 실행하고, 끝나면 프로젝트 오케스트레이터를 깨워 결과를 전합니다)':' (상위 실행이 끝나 따로 실행하고, 끝나면 대화에 결과를 남깁니다)')+'.'});
 }

 /** The model, effort and tier the sub-agent last ran with (its latest `run.started`); the conversation's model when that is gone. */
 private async childChoice(runId:string,model:string|null,mainSessionId:string):Promise<{binding?:ResumeBinding;effort?:NativeEffort;tier?:NativeTier}>{
  const [started]=await this.host.db.sql`SELECT payload FROM native_events WHERE run_id=${runId} AND type='run.started' ORDER BY seq DESC LIMIT 1`;
  const info=json(started?.payload),wanted=typeof info.model==='string'?info.model:model;
  const effort=NativeEffort.safeParse(info.effort),tier=NativeTier.safeParse(info.tier);
  const base=await this.host.binding(mainSessionId);
  if(!base)return {};
  if(wanted){
   const list=await this.host.connections().catch(()=>[] as RouterConnection[]),own=list.find(item=>item.id===base.connectionId);
   const found=own?findModel(list,own,wanted):null;
   if(found&&found.model===wanted)return {binding:{connectionId:found.connectionId,model:found.model},...effort.success?{effort:effort.data}:{},...tier.success?{tier:tier.data}:{}};
  }
  return {binding:base};
 }

 /**
  * The context of a sub-agent that has no saved transcript (it ran before transcripts were kept for sub-agents): its task, its last
  * todo list, its recent tool calls with the start of their results, and its last message, bounded.
  */
 private async rebuilt(sessionId:string):Promise<string>{
  const db=this.host.db;
  const [first]=await db.sql`SELECT prompt FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at,rowid LIMIT 1`;
  const events=(await db.sql`SELECT type,payload FROM native_events WHERE session_id=${sessionId} AND type IN ('tool.start','tool.result','message.final','message.interim') ORDER BY seq DESC LIMIT 400`).reverse().map(row=>({type:String(row.type),payload:json(row.payload)}));
  let todos='',last='';
  const calls=new Map<string,{name:string;about:string;result?:string}>(),order:string[]=[];
  for(const {type,payload} of events){
   if((type==='message.final'||type==='message.interim')&&typeof payload.text==='string')last=payload.text;
   const callId=String(payload.toolCallId??''),name=String(payload.name??'tool');
   if(type==='tool.start'){
    const input=json(payload.input);
    if(name==='todo_write'){const list=NativeTodoList.safeParse(input);if(list.success)todos=list.data.todos.map(todo=>'- ['+todo.status+'] '+todo.content).join('\n');continue;}
    const about=['command','path','url','query','action','task'].flatMap(key=>typeof input[key]==='string'?[key+': '+clip(line(String(input[key])),200)]:[]).join(', ');
    calls.set(callId,{name,about});order.push(callId);
   }else if(type==='tool.result'&&name==='todo_write'&&!payload.isError&&Array.isArray(payload.todos))todos=NativeTodoList.shape.todos.safeParse(payload.todos.slice(0,20)).data?.map(todo=>'- ['+todo.status+'] '+todo.content).join('\n')??todos;
   else if(type==='tool.result'&&calls.has(callId))calls.get(callId)!.result=(payload.isError?'오류: ':'')+clip(line(String(payload.summary??'')),300);
  }
  const steps=order.slice(-30).map(callId=>{const call=calls.get(callId)!;return '- '+call.name+(call.about?' ('+call.about+')':'')+' → '+(call.result??'(결과 없음: 끝나지 않았을 수 있습니다)');});
  const parts=['원래 작업:\n'+clip(String(first?.prompt??''),4000),todos&&'마지막 할 일 목록:\n'+todos,steps.length&&'최근 도구 호출'+(order.length>steps.length?' (마지막 '+steps.length+'개 / 전체 '+order.length+'개)':'')+':\n'+steps.join('\n'),last&&'마지막 메시지:\n'+clip(last,2000)].filter(Boolean);
  return '\n\n[AgentOS] 이 하위 에이전트의 대화 기록 파일이 없어, 기록된 단계로 맥락을 대신합니다.\n\n'+clip(parts.join('\n\n'),contextLimit);
 }

 /**
  * A sub-agent that ran on its own (its parent had finished) ended: its result goes to the conversation. Into the run working there
  * (it reads it between its steps), else as a recorded notice that the chat shows and the next run of the conversation reads.
  */
 private async report(child:Identity,mainSessionId:string,title:string,requester:NativeRequester|null){
  const [row]=await this.host.db.sql`SELECT state,final_text,error_message FROM native_runs WHERE id=${child.id}`;
  if(!row)return;
  const state=String(row.state) as NativeRunState,finalText=nullable(row.final_text),error=nullable(row.error_message);
  const head='↩️ 이어서 실행한 하위 에이전트 "'+title+'"('+child.id+')이(가) '+(stateWords[state]??state)+'.';
  const body=finalText?'\n\n'+clip(finalText.trim(),6000):error?'\n\n오류: '+clip(error,600):'';
  const key='resume-notice:'+child.id;
  if(await this.host.steer(mainSessionId,'[AgentOS] '+head+clip(body,3000),key,'AgentOS',requester).catch(()=>false))return;
  const [session]=await this.host.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${mainSessionId}`;
  const id=randomUUID(),now=new Date().toISOString();
  try{await this.host.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,idempotency_key,prompt,prompt_hash,state,started_at) VALUES(${this.host.generationId??null},${id},${mainSessionId},'main',${key},'',${createHash('sha256').update('').digest('hex')},'running',${now})`;}
  catch(error){
   // Posted already (the same sub-agent run reports once).
   const [posted]=await this.host.db.sql`SELECT id FROM native_runs WHERE session_id=${mainSessionId} AND idempotency_key=${key}`;
   if(posted)return;
   throw error;
  }
  const notice={id,sessionId:mainSessionId,parentId:null,role:'main' as const};
  await this.host.emit(notice,'run.started',{model:null,notice:'resume'});
  const text=head+body;
  await this.host.emit(notice,'message.final',{text});
  await this.host.finish(notice,text);
  this.notes.set(mainSessionId,[...this.notes.get(mainSessionId)??[],'[AgentOS] '+head+clip(body,3000)].slice(-5));
  if(session&&session.channel!=='console'&&typeof session.external_ref==='string')this.host.announce({runId:id,sessionId:mainSessionId,fromRunId:child.id,channel:String(session.channel),externalRef:session.external_ref,at:Date.now(),notice:'↩️ 이어서 실행한 하위 에이전트가 끝났습니다.'});
 }

 /** `/resume [메모]` and `/continue [메모]` answered as text: what started, or why nothing did. */
 async answer(sessionId:string,input:{note?:string;requester:NativeRequester|null;sender?:string|undefined}):Promise<string>{
  try{return (await this.resume(sessionId,{...input,reopen:true})).text;}
  catch(error){
   if(error instanceof AppError&&error.status<500)return '이어서 진행하지 못했습니다: '+error.message;
   throw error;
  }
 }

 /** resume_agent: the calling main run continues one of its conversation's sub-agents; the new run is its child. */
 async resumeAgent(parent:ResumeRun,input:z.infer<typeof ResumeAgentInput>):Promise<string>{
  let sessionId=input.sessionId;
  if(input.runId){
   const [row]=await this.host.db.sql`SELECT session_id,role FROM native_runs WHERE id=${input.runId}`;
   if(!row||row.role==='main')throw new AppError('not_found','이 대화의 하위 에이전트 실행이 아닙니다: '+input.runId,404);
   sessionId=String(row.session_id);
  }
  const [session]=await this.host.db.sql`SELECT parent_session_id FROM native_sessions WHERE id=${sessionId!}`;
  if(!session||nullable(session.parent_session_id)!==parent.sessionId)throw new AppError('not_found','이 대화의 하위 에이전트가 아닙니다: '+(input.runId??input.sessionId),404);
  const accepted=await this.resume(sessionId!,{note:input.note,requester:null,attach:parent});
  return (accepted.created?'Resumed':'Already resuming')+' sub-agent in session '+accepted.sessionId+' as run '+accepted.runId+'. Use wait_agent with this runId.';
 }
}
