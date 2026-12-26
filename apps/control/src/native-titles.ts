import {permitsModel,readSubagentModels} from './native-subagent-models.ts';
/**
 * Conversation and sub-session titles of the native agent. NativeAgentService (native-agent.ts) keeps
 * thin methods of the same names. A small model names a conversation from its first message (titleFirst) and follows where it went
 * (retitle); a child's sub-session is named by its task and work (titleChild, childTitle) and once it finished (retitleChild). A
 * title a person chose (setSessionTitle, renameSession) is kept. The service hands in what it needs through `TitleHost`.
 */
import {setImmediate} from 'node:timers/promises';
import type {z} from 'zod';
import {AppError,type ModelSpec} from '@agent-os/contracts';
import {effortsOf,type NativeEventType,type NativeRole,type NativeTodo} from '@agent-os/contracts/native-agent';
import type {Database} from '@agent-os/db';
import {HostAssistant} from '../../../packages/runner/src/harness/pi-model-stream.ts';
import {wireJson} from './native-compaction-log.ts';
import {redactedStream,type Redactor} from './llm-redaction.ts';
import {streamTimer} from './native-stats.ts';
import {subTitleLength,tidyTitle} from './native-title.ts';
import type {NativeTitled} from './native-channel.ts';
import type {NativeUsageSource} from '@agent-os/contracts/native-stats';
import type {NativeModels} from './native-agent.ts';
import {autoEligible} from './model-allowlist.ts';
import {isOllamaProvider} from '@agent-os/contracts/ollama';
import {backgroundLightModel,backgroundWithRecovery,type LightModelHost} from './light-model.ts';

/** Prompts for a sub-session's title. Both start like the conversation title's, so they are recognisably title requests. */
const childTitleSystem='You write the title of a task that an AI agent handed to a sub-agent. Reply with the title only: at most 30 characters, in Korean, no quotes, no trailing period. Name what the task is about, like a short work item (for example "로그인 버그 수정" or "항공권 최저가 조사"). Ignore boilerplate such as the working directory, descriptions of the environment, roles and rules.';
const childDoneTitleSystem='You write the title of a task that a sub-agent has finished. Reply with the title only: at most 30 characters, in Korean, no quotes, no trailing period. Say concretely what was done or found, like a short work item (for example "로그인 토큰 만료 버그 수정" or "서울-도쿄 최저가 항공권 5건"). Do not mention whether it succeeded or failed: that is shown separately. Ignore boilerplate such as the working directory, roles and rules.';
const childProgressTitleSystem='You write the title of a task that a sub-agent is working on right now. Reply with the title only: at most 30 characters, in Korean, no quotes, no trailing period. Name the work as it stands now, from its todo list and latest message, like a short work item (for example "로그인 토큰 만료 검사 수정" or "항공권 가격 비교표 작성"). Ignore boilerplate such as the working directory, roles and rules.';
const chatTitleSystem='You write the title of a chat. Reply with the title only: at most 30 characters, no quotes, no trailing period, in the language the user writes in. Name the topic or task, not the greeting.';
const chatRetitleSystem='You write the title of a chat whose topic may have moved on. You get its current title and its latest exchanges. If the current title still names what the conversation is about now, reply with exactly KEEP. Otherwise reply with a new title only: at most 30 characters, no quotes, no trailing period, in the language the user writes in, naming the current topic or task.';
/**
 * Title cost bounds. A child makes at most `maxChildTitleCalls` small-model calls while it works (start, first todo list, refreshes
 * every `titleRefreshMs` when its work changed); the title from its answer is one more. A conversation is titled from its first
 * message, then checked after its first answer and after every second run (and after a compaction).
 */
const maxChildTitleCalls=5,titleRefreshMs=5*60_000,retitleEveryRuns=2,titleOutput=200,titleThinkingOutput=2048;
const preview=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const nullable=(value:unknown)=>value===null||value===undefined?null:String(value);

/** A short request of the small model besides a title (NativeTitles.sideText): what it is for (said in an error), its bounds. */
interface SideRequest {what:string;signal:AbortSignal;output:number;thinkingOutput:number}
/** The model connection a title is written with (NativeAgentService's Binding). */
export interface TitleBinding {connectionId:string;model:string}
/** A child's titles while it works: its task, the small-model calls made (capped), the timer that refreshes them, its newest todo list, whether that was titled yet, and what the last title was written from. */
export interface ChildTitles {task:string;calls:number;timer?:NodeJS.Timeout;todos?:NativeTodo[];todoTitled:boolean;basis?:string}
/** What the titles read and set on a run (the service's ActiveRun). */
export interface TitleRun {id:string;sessionId:string;parentId:string|null;role:NativeRole;quotaRetry?:TitleBinding;childTitles?:ChildTitles;closing:boolean;compacted?:string;steers:string[]}
/** The slice of NativeAgentService the titles use. */
export interface TitleHost {
 recoverBackgroundModel?:LightModelHost['recoverBackgroundModel'];
 readonly db:Database;
 readonly options:{readonly models:Pick<NativeModels,'models'|'connections'|'streamApproved'>;store?:{get(name:string):Promise<string|undefined>};onError?:(error:unknown)=>void;titleRefreshMs?:number};
 /** The output limit of the agent's model requests (native-agent.ts outputLimit). */
 readonly outputLimit:number;
 isClosed():boolean;
 emit(run:{id:string;sessionId:string;parentId:string|null;role:NativeRole},type:NativeEventType,payload:Record<string,unknown>):Promise<void>;
 track(job:Promise<void>):Promise<void>;
 defaultConnection():string|null|undefined;
 /** The owner's 먼저 쓰기 account for a request naming `choice` (NativeAgentService.firstAccount); the connection it names without one. */
 firstAccount?(choice:TitleBinding):Promise<string>;
 redactorFor(sessionId:string|null|undefined):Promise<Redactor|null>;
 noteUsage(owner:{id:string;sessionId:string}|null|undefined,source:NativeUsageSource,connectionId:string,label:string|undefined,spec:{id:string;provider:string;cost:{input:number;output:number;cacheRead:number;cacheWrite:number}},timer:ReturnType<typeof streamTimer>,message:unknown,effort?:string):Promise<unknown>;
}

export class NativeTitles {
 /** Title models that failed (connection/model), each reported once; and per conversation, how many answered runs it had when its title was last checked. */
 private readonly titleFailures=new Set<string>();
 private readonly titleChecked=new Map<string,number>();
 /** Channels told about each new conversation title (see onTitled). */
 private readonly titledListeners=new Set<(item:NativeTitled)=>void>();
 constructor(private readonly host:TitleHost){}
 private readonly stop=new AbortController();
 private readonly jobs=new Map<string,{active?:string;pending:Map<string,()=>Promise<void>>}>();
 close(){this.stop.abort();}
 /** One worker per session, separate from the run queue. Coalesce pending work of each kind. */
 private enqueue(run:TitleRun,key:string,work:()=>Promise<void>){
  if(run.quotaRetry||this.host.isClosed())return;
  const existing=this.jobs.get(run.sessionId);
  if(existing){
   if(existing.active!==key||key==='refresh')existing.pending.set(key,work);
   return;
  }
  const job:{active?:string;pending:Map<string,()=>Promise<void>>}={pending:new Map([[key,work]])};
  this.jobs.set(run.sessionId,job);
  this.host.track(setImmediate().then(async()=>{
   try{
    while(job.pending.size&&!this.host.isClosed()){
     const [kind,next]=job.pending.entries().next().value!;
     job.pending.delete(kind);job.active=kind;
     try{await next();}catch(error){this.host.options.onError?.(error);}
    }
   }finally{this.jobs.delete(run.sessionId);}
  }));
 }
 // Serialize the write and its notifications, never the model call, with manual renames.
 private readonly writes=new Map<string,Promise<unknown>>();
 private write<T>(sessionId:string,task:()=>Promise<T>):Promise<T>{
  const next=(this.writes.get(sessionId)??Promise.resolve()).catch(()=>undefined).then(task);
  this.writes.set(sessionId,next);
  return next.finally(()=>{if(this.writes.get(sessionId)===next)this.writes.delete(sessionId);});
 }
 /** A conversation title as a model wrote it, made fit to show (first line, no quotes, markdown or trailing period). */
 private chatTitle(text:string){return preview((text.trim().split('\n')[0]??'').replace(/^(?:title|제목)\s*[:：]\s*/i,'').replace(/^["'“‘「#*\s]+|["'”’」*.\s]+$/g,''),60);}
 /** Sets a session's title when it differs and tells listeners with a `session.titled` event; true when it changed. */
 private setTitle(run:TitleRun,title:string,final=false){
  return this.write(run.sessionId,()=>this.publishTitle(run,title,final));
 }
 private async publishTitle(run:TitleRun,title:string,final:boolean){
  if(this.host.isClosed())return;
  const [current]=await this.host.db.sql`SELECT title FROM native_sessions WHERE id=${run.sessionId}`;
  if(!current)return;
  // MCP and A2A handoffs (mcp-agent.ts) keep their origin prefix across automatic titles.
  const origin=/^🔌 (?:MCP|A2A): [^·\n]{1,80} · /u.exec(String(current.title))?.[0];
  if(title&&origin&&!title.startsWith(origin))title=(origin+title).slice(0,200);
  // Check the durable manual flag in the write itself, including same-text manual renames and legacy events.
  const changed=title&&await this.host.db.sql`UPDATE native_sessions SET title=${title} WHERE id=${run.sessionId} AND title=${current.title} AND title<>${title} AND title_manual=0 AND NOT EXISTS(SELECT 1 FROM native_events WHERE session_id=${run.sessionId} AND type='session.titled' AND json_extract(payload,'$.manual')=1) RETURNING id`;
  if(changed&&changed.length){
   await this.host.emit(run,'session.titled',{title,...final?{final:true}:{}});
   if(!final)await this.announceTitle(run.sessionId,title,false);
  }else if(final){
   const [latest]=await this.host.db.sql`SELECT title FROM native_sessions WHERE id=${run.sessionId}`;
   if(latest)await this.host.emit(run,'session.titled',{title:String(latest.title),final:true});
  }
 }
 private async userTitled(sessionId:string){
  const [row]=await this.host.db.sql`SELECT id FROM native_sessions WHERE id=${sessionId} AND (title_manual=1 OR EXISTS(SELECT 1 FROM native_events WHERE session_id=${sessionId} AND type='session.titled' AND json_extract(payload,'$.manual')=1))`;
  return !!row;
 }
 private async announceTitle(sessionId:string,title:string,manual:boolean){
  const [session]=await this.host.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${sessionId}`;
  const item:NativeTitled={sessionId,channel:nullable(session?.channel)===null?null:String(session!.channel),externalRef:nullable(session?.external_ref)===null?null:String(session!.external_ref),title,manual};
  if(!manual&&await this.userTitled(sessionId))return;
  for(const listener of this.titledListeners){try{listener(item);}catch(error){this.host.options.onError?.(error);}}
 }
 /** A chat channel follows the titles of its conversations (see NativeChannelGateway.onTitled). */
 onTitled(listener:(item:NativeTitled)=>void){
  this.titledListeners.add(listener);
  return ()=>{this.titledListeners.delete(listener);};
 }
 /**
  * Gives a main conversation the title a person (or the agent, asked by one) chose. It is kept: no automatic title replaces it.
  * The title is recorded as a `session.titled` event (`manual`) of the newest run if there is one.
  */
 setSessionTitle(sessionId:string,raw:string):Promise<{title:string;changed:boolean;kept:boolean}>{
  return this.write(sessionId,()=>this.writeManualTitle(sessionId,raw));
 }
 private async writeManualTitle(sessionId:string,raw:string){
  const title=preview(raw.replace(/\s+/g,' ').trim(),100);
  if(!title)throw new AppError('invalid_input','제목이 비어 있습니다.',422);
  const [session]=await this.host.db.sql`SELECT title,parent_session_id FROM native_sessions WHERE id=${sessionId}`;
  if(!session)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
  if(nullable(session.parent_session_id)!==null)throw new AppError('invalid_input','하위 에이전트 대화의 제목은 바꿀 수 없습니다.',422);
  const [last]=await this.host.db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at DESC,rowid DESC LIMIT 1`;
  const changed=String(session.title)!==title;
  await this.host.db.sql`UPDATE native_sessions SET title=${title},title_manual=1 WHERE id=${sessionId}`;
  if(last)await this.host.emit({id:String(last.id),sessionId,parentId:null,role:'main'},'session.titled',{title,manual:true});
  if(changed||last)await this.announceTitle(sessionId,title,true);
  return {title,changed,kept:true};
 }
 /** The chat thread of a Discord conversation was renamed by a person (NativeChannelGateway.renameSession). */
 async renameSession(input:{channel:'discord';externalRef:string;title:string}):Promise<{found:boolean;changed:boolean}>{
  const [row]=await this.host.db.sql`SELECT id FROM native_sessions WHERE channel=${input.channel} AND external_ref=${input.externalRef} AND parent_session_id IS NULL`;
  if(!row)return {found:false,changed:false};
  const result=await this.setSessionTitle(String(row.id),input.title);
  return {found:true,changed:result.changed};
 }
 /** Whether a small model has titled this session before (each title it wrote is a `session.titled` event). */
 private async modelTitled(sessionId:string){
  const [row]=await this.host.db.sql`SELECT seq FROM native_events WHERE session_id=${sessionId} AND type='session.titled' LIMIT 1`;
  return row!==undefined;
 }
 /**
  * A conversation is named by the small model from its first message as soon as its first run starts, so the name never waits for
  * the answer; the first line the channel gave it as a title shows until then. Later titles come from `retitle`.
  */
 titleFirst(run:TitleRun,prompt:string){
  this.enqueue(run,'first',async()=>{
   const [session]=await this.host.db.sql`SELECT parent_session_id FROM native_sessions WHERE id=${run.sessionId}`;
   if(!session||nullable(session.parent_session_id)!==null)return;
   const [answered]=await this.host.db.sql`SELECT id FROM native_runs WHERE session_id=${run.sessionId} AND role='main' AND turns>0 LIMIT 1`;
   if(answered||await this.modelTitled(run.sessionId))return;
   const title=this.chatTitle(await this.titleText(chatTitleSystem,'대화의 첫 메시지:\n'+preview(prompt,2000),run));
   if(title)await this.setTitle(run,title);
  });
 }
 /**
  * The title follows where the conversation went: after its first answer, then after every `retitleEveryRuns` answered runs and after
  * each compaction, the small model gets the current title with the latest exchanges and keeps it (KEEP) or writes a new one. A
  * conversation no model has titled yet simply gets a title. The run count of the last check is kept in memory: after a restart
  * the next finished run checks. Messages steered into a run are part of its exchange, so the check after the run sees them.
  */
 retitle(run:TitleRun){this.enqueue(run,'refresh',()=>this.refresh(run));}
 private async refresh(run:TitleRun){
  const [session]=await this.host.db.sql`SELECT title,parent_session_id FROM native_sessions WHERE id=${run.sessionId}`;
  if(!session||nullable(session.parent_session_id)!==null||await this.userTitled(run.sessionId))return;
  const [count]=await this.host.db.sql`SELECT count(*) AS n FROM native_runs WHERE session_id=${run.sessionId} AND role='main' AND turns>0`;
  const answered=Number(count?.n??0),checked=this.titleChecked.get(run.sessionId);
  const due=run.compacted!==undefined||checked===undefined||answered-checked>=retitleEveryRuns;
  if(!due)return;
  this.titleChecked.set(run.sessionId,answered);
  const rows=await this.host.db.sql`SELECT id,substr(prompt,1,401) AS prompt,substr(final_text,1,401) AS final_text FROM native_runs WHERE session_id=${run.sessionId} AND role='main' AND turns>0 ORDER BY created_at DESC,rowid DESC LIMIT 3`;
  const recent=rows.reverse().map(row=>'사용자: '+preview(String(row.prompt),400)+(String(row.id)===run.id&&run.steers.length?'\n사용자(작업 중 추가 지시): '+run.steers.slice(-2).map(text=>preview(text,200)).join(' / '):'')+'\n에이전트: '+preview(String(row.final_text??''),400)).join('\n\n');
  const summary=run.compacted?'지금까지의 대화 요약:\n'+preview(run.compacted,800)+'\n\n':'';
  const current=String(session.title??'');
  const titled=await this.modelTitled(run.sessionId);
  const reply=this.chatTitle(titled
   ?await this.titleText(chatRetitleSystem,'현재 제목: '+current+'\n\n'+summary+'최근 대화:\n'+recent,run)
   :await this.titleText(chatTitleSystem,'대화:\n'+summary+recent,run));
  if(!reply||/^(?:keep|same|유지)$/i.test(reply)||reply===current)return;
  await this.setTitle(run,reply);
 }
 private async titleText(system:string,content:string,owner:TitleRun):Promise<string>{
  if(this.host.isClosed()||await this.userTitled(owner.sessionId))return '';
  const model=await backgroundLightModel(this.host.options.models,this.host.options.store,this.host.defaultConnection(),this.host.firstAccount);
  if(!model||this.host.isClosed()||await this.userTitled(owner.sessionId))return '';
  const {connectionId,spec}=model;
  const result=await backgroundWithRecovery(this.host.options.models,{connectionId,model:spec.id},spec,this.host.recoverBackgroundModel,(id,chosen)=>this.titleRequest(id,chosen,system,content,owner)).catch((error:unknown)=>({text:'',problem:error instanceof Error?error.message:String(error)}));
  if(!result.text)this.reportFailure(connectionId,spec.id,result.problem);
  return result.text;
 }
 private reportFailure(connectionId:string,model:string,problem:string,side?:SideRequest){
  const key=(side?'side:':'')+connectionId+'/'+model;
  if(this.titleFailures.has(key)||this.host.isClosed())return;
  this.titleFailures.add(key);
  this.host.options.onError?.(new Error((side?'보조 모델 '+model+'이(가) '+side.what+'을(를) 하지 못했습니다: ':'제목 모델 '+model+'이(가) 제목을 쓰지 못했습니다: ')+problem));
 }
 private async sideModelText(wanted:TitleBinding,system:string,content:string,owner?:{id:string;sessionId:string},side?:SideRequest):Promise<string>{
  const binding={...wanted,connectionId:await this.host.firstAccount?.(wanted)??wanted.connectionId};
  const policy=await readSubagentModels(this.host.options.store);
  const specs=(await this.host.options.models.models(binding.connectionId)).items.filter(item=>permitsModel(policy,item,item.provider)),own=specs.find(item=>item.id===binding.model);
  // (An Ollama connection's other models are never picked by name: the conversation's own model writes the title.)
  const small=specs.filter(item=>item.input.includes('text')&&!isOllamaProvider(item.provider)&&autoEligible(item)&&/haiku|luna|(?:^|[-_.\s])(?:mini|nano|flash|lite|small|instant)(?=$|[-_.\s])/i.test(item.id)).sort((a,b)=>a.cost.input+a.cost.output-b.cost.input-b.cost.output)[0];
  for(const spec of [...new Set([small,own])]){
   if(!spec||this.host.isClosed()||side?.signal.aborted)continue;
   const result=await backgroundWithRecovery(this.host.options.models,{...binding,model:spec.id},spec,this.host.recoverBackgroundModel,(id,chosen)=>this.titleRequest(id,chosen,system,content,owner,side),side?.signal).catch((error:unknown)=>({text:'',problem:error instanceof Error?error.message:String(error)}));
   if(result.text)return result.text;
   this.reportFailure(binding.connectionId,spec.id,result.problem,side);
  }
  return '';
 }
 /**
  * One short request to the small model (the cheapest-looking model of the conversation's connection,
  * then its own) for something besides a title – the judgement of a chat answer (native-chat-answer.ts). '' when no model answered
  * within `timeoutMs` (every model tried counts against it). Counted as a side request ('side') in the usage statistics.
  */
 async sideText(binding:TitleBinding,system:string,content:string,owner:{id:string;sessionId:string}|undefined,limits:{what:string;timeoutMs:number;output:number;thinkingOutput:number}):Promise<string>{
  const side:SideRequest={...limits,signal:AbortSignal.timeout(limits.timeoutMs)};
  return this.sideModelText(binding,system,content,owner,side).catch(()=>'');
 }
 private async titleRequest(connectionId:string,spec:z.infer<typeof ModelSpec>,system:string,content:string,owner?:{id:string;sessionId:string},side?:SideRequest):Promise<{text:string;problem:string}>{
  const efforts=effortsOf(spec),lowest=spec.reasoning===false||efforts.includes('off')?undefined:efforts.find(level=>level!=='off');
  const request=wireJson({context:{systemPrompt:system,messages:[{role:'user',content,timestamp:Date.now()}],tools:[]},options:{maxTokens:Math.min(spec.maxTokens,lowest?side?.thinkingOutput??titleThinkingOutput:side?.output??titleOutput),...lowest?{reasoning:lowest}:{}}});
  const signal=side?AbortSignal.any([side.signal,AbortSignal.timeout(30_000)]):AbortSignal.any([this.stop.signal,AbortSignal.timeout(30_000)]),timer=streamTimer();
  let text='',problem='no reply';
  const redactor=await this.host.redactorFor(owner?.sessionId);
  for await(const event of redactedStream(redactor,request,body=>this.host.options.models.streamApproved(connectionId,spec.id,body,{signal,assertCurrent:async()=>{if(this.host.isClosed())throw new AppError('native_agent_blocked','Control가 종료되는 중입니다.',409);}},this.host.outputLimit))){
   timer.see(event.type);
   if(event.type==='error'){
    await this.host.noteUsage(owner,side?'side':'title',connectionId,undefined,spec,timer,event.error,lowest??(spec.reasoning?'off':undefined));
    const failed=HostAssistant.safeParse(event.error);
    return {text:'',problem:failed.success?(failed.data.errorCode?failed.data.errorCode+': ':'')+(failed.data.errorMessage??'error'):'error'};
   }
   if(event.type==='done'){
    await this.host.noteUsage(owner,side?'side':'title',connectionId,undefined,spec,timer,event.message,lowest??(spec.reasoning?'off':undefined));
    const reply=HostAssistant.parse(event.message);
    if(!side&&reply.stopReason!=='stop')return {text:'',problem:'stop: '+reply.stopReason};
    text=reply.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('').trim();
    if(!text)problem=(reply.content.some(block=>block.type==='thinking')?'only reasoning, no text':'empty reply')+' (stop: '+reply.stopReason+')';
   }
  }
  return {text,problem};
 }
 /**
  * A child's sub-session is named by its task: a heuristic title at once (see taskTitle), then what the small model makes of the
  * task as it starts, then of the work as it goes (its first todo list, and every `titleRefreshMs` when its todo list or latest
  * message moved on), then (retitleChild) of the task and its answer once it finished. Each new title is a `session.titled` event,
  * so the console list and Discord follow it. A title that cannot be written leaves the previous one; the run never fails for it.
  */
 titleChild(run:TitleRun,task:string){
  if(run.quotaRetry||this.host.isClosed())return;
  const titles:ChildTitles={task,calls:0,todoTitled:false};
  run.childTitles=titles;
  this.childTitle(run,childTitleSystem,async()=>'작업:\n'+preview(task,1500));
  titles.timer=setInterval(()=>{if(!run.closing&&!this.host.isClosed())this.childTitle(run,childProgressTitleSystem,()=>this.childProgress(run));},this.host.options.titleRefreshMs??titleRefreshMs);
  titles.timer.unref();
 }
 /** A child wrote its todo list: the first one says what the work is, so it is titled from it at once. */
 todoWritten(run:TitleRun,todos:NativeTodo[]){
  const titles=run.childTitles;
  if(!titles)return;
  titles.todos=todos;
  if(titles.todoTitled)return;
  titles.todoTitled=true;
  this.childTitle(run,childProgressTitleSystem,()=>this.childProgress(run));
 }
 /**
  * One small-model title for a working child, after the ones before it. `content` is read when its turn comes and is null when
  * nothing changed; at most `maxChildTitleCalls` calls are made while it works, and a title is only emitted when it differs.
  */
 private childTitle(run:TitleRun,system:string,content:()=>Promise<string|null>){
  const titles=run.childTitles;
  if(!titles||titles.calls>=maxChildTitleCalls)return;
  this.enqueue(run,system===childTitleSystem?'first':'progress',async()=>{
   if(titles.calls>=maxChildTitleCalls||system!==childTitleSystem&&run.closing)return;
   const prompt=await content();
   if(prompt===null)return;
   titles.calls++;
   const title=tidyTitle(await this.titleText(system,prompt,run),subTitleLength);
   if(title)await this.setTitle(run,title);
  });
 }
 /** What a working child is doing now, for its title: its task, newest todo list and latest message; null when that has not changed since the last title. */
 private async childProgress(run:TitleRun):Promise<string|null>{
  const titles=run.childTitles;
  if(!titles)return null;
  const [said]=await this.host.db.sql`SELECT payload FROM native_events WHERE run_id=${run.id} AND type IN ('message.final','message.interim') ORDER BY seq DESC LIMIT 1`;
  const payload=said?.payload as {text?:unknown}|undefined,text=typeof payload?.text==='string'?payload.text.trim():'';
  const todos=titles.todos??[],current=todos.find(todo=>todo.status==='in_progress')??todos.find(todo=>todo.status==='pending');
  const basis=(current?.content??'')+'\n'+preview(text,300);
  if(!todos.length&&!text||basis===titles.basis)return null;
  titles.basis=basis;
  return '작업:\n'+preview(titles.task,1500)+(todos.length?'\n\n할 일 목록:\n'+todos.slice(0,8).map(todo=>'- ['+todo.status+'] '+preview(todo.content,120)).join('\n'):'')+(current?'\n\n지금 하는 일: '+preview(current.content,200):'')+(text?'\n\n최근 메시지:\n'+preview(text,800):'');
 }
 /** The title of a finished child, from its task and answer; always ends with a `session.titled` event marked final (the title may be unchanged). */
 retitleChild(run:TitleRun,prompt:string,outcome:{finalText:string|null}){
  clearInterval(run.childTitles?.timer);
  this.enqueue(run,'final',async()=>{
   let title='';
   const answer=outcome.finalText?.trim();
   if(answer){
    try{title=tidyTitle(await this.titleText(childDoneTitleSystem,'작업:\n'+preview(run.childTitles?.task??prompt,1000)+'\n\n결과:\n'+preview(answer,1500),run),subTitleLength);}
    catch(error){this.host.options.onError?.(error);}
   }
   await this.setTitle(run,title,true);
  });
 }
}
