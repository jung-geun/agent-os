import {channelDeadline} from './channel-deadline.ts';
import {withoutAccountEmail} from '@agent-os/contracts/native-reply';
import {setTimeout as delay} from 'node:timers/promises';
import {NativeTodoList,NativeTodo,type NativeEvent,type NativeRole,type NativeRunState} from '@agent-os/contracts/native-agent';
import {compactionEntry,compactionFailureNotice,compactionLiveLine} from '@agent-os/contracts/native-compaction';
import {clipFenced,discordTables} from './discord-tables.ts';
import {subAgentName,taskTitle} from './native-title.ts';
import {applyRunStatus,newRunStatus,runStatusLine,runSummaryLine,modelBreakdown,type RunStatus,type RunStatusContext} from '@agent-os/contracts/native-run-status';
import {clipText,handoffNotice,shortDuration,thinkingHidden,thinkingTail,toolBrief,toolOutcome} from '@agent-os/contracts/native-activity';

/**
 * Live rendering of a native run in Discord: one message per agent that is edited as the run streams, showing its todo list,
 * the text it is writing and the tool it is using. Child agents get a thread of their own (a separate message in a DM, where
 * Discord has no threads). Pure folding and rendering live here; the REST calls are given by the channel service.
 */

/** Discord rejects messages over 2000 characters; live views stay under this so the decorations always fit. */
export const liveLimit=1900;
/**
 * Todo items: ⏳ to do, 🔥 being done, ✅ done; an item a run left open shows ❌ when the run failed and ❄️ when it was cancelled
 * or interrupted (frozen where it stopped).
 */
export const todoIcons={pending:'⏳',in_progress:'🔥',completed:'✅',failed:'❌',frozen:'❄️'} as const;
/** A run: ⏰ waiting its turn, ⚡ working, ✅ done, ❌ failed, 🚫 cancelled, ⚠️ interrupted (AgentOS restarted). */
const stateIcons:Record<NativeRunState,string>={queued:'⏰',running:'⚡',succeeded:'✅',failed:'❌',cancelled:'🚫',interrupted:'⚠️'};
/** What a running agent is doing right now, one icon per kind of step. */
const toolIcons:Record<string,string>={exec:'💻',read_file:'📖',read_document:'📄',read_pdf:'📄',write_file:'📝',edit_file:'✏️',list_dir:'📂',browser:'🌐',spawn_agent:'🤖',task_graph:'🧩',wait_agent:'⏳',list_agents:'📋',cancel_agent:'🛑',ask_user:'❓',todo_write:'📋',agentos_upgrade:'🛠️',memory_search:'🔍',memory_remember:'🧠'};
/** The mark of a child's model ladder line (agent.modelEscalation). */
const ladderIcon='🪜';
export const activityIcons={thinking:'💭',say:'💬',writing:'✍️',parallel:'⚡',thread:'🧵',child:'🤖',pictures:'🖼️',warning:'⚠️',question:'❓',answered:'✅',todo:'📋'} as const;
export const stateNames:Record<NativeRunState,string>={queued:'대기 중',running:'진행 중',succeeded:'완료',failed:'실패',cancelled:'취소됨',interrupted:'중단됨'};
/** Children are named by what they do (their title), not by role: whatever the role, the owner sees a "하위 에이전트". */
export const roleNames:Record<NativeRole,string>={main:'메인 에이전트',coding:subAgentName,task:subAgentName};
const toolNames:Record<string,string>={memory_search:'기억 검색',memory_remember:'기억 저장',exec:'명령 실행',read_file:'파일 읽기',read_document:'문서 읽기',read_pdf:'문서 읽기',write_file:'파일 쓰기',edit_file:'파일 수정',list_dir:'폴더 보기',browser:'브라우저',spawn_agent:'하위 에이전트 시작',task_graph:'작업 그래프',wait_agent:'하위 에이전트 대기',list_agents:'하위 에이전트 목록',cancel_agent:'하위 에이전트 취소',ask_user:'질문',todo_write:'할 일 갱신',agentos_upgrade:'AgentOS 업그레이드'};

/** Cuts to `max` UTF-16 units (what Discord's length limit counts), never inside a surrogate pair. */
export const clip=clipText;
export const oneLine=(value:string)=>value.replace(/\s+/g,' ').trim();
/** Neutralises markdown that would break the line it is put in (a tool argument, a task title). */
const plain=(value:string)=>value.replace(/[`*_~|>#\\[\]]/g,match=>'\\'+match);

/**
 * One step of a run's activity log: what it said between tool calls, what it was thinking (`hidden`: the provider kept it hidden;
 * `open` while more of it streams) and each tool call with its outcome. `group` joins calls that ran at the same time.
 */
export type ActivityStep=
 |{kind:'say';text:string}
 /** A line AgentOS adds: a command moved to a background job because a message arrived (handoffNotice). */
 |{kind:'note';text:string}
 |{kind:'think';text:string;hidden:boolean;open:boolean}
 |{kind:'tool';id:string;name:string;input:unknown;source?:'antigravity-cli';group:number;startedAt:number;state:'running'|'done'|'failed';durationMs?:number;outcome?:string};
/** Steps a fold keeps (older ones are only counted), and how much of a reasoning it keeps: its end, which is what is shown. */
const keptSteps=40,keptThinking=1200;
const eventTime=(event:NativeEvent)=>{const at=Date.parse(event.at);return Number.isFinite(at)?at:Date.now();};

/** One agent's run as far as its events tell. */
export class RunFold {
 state:NativeRunState='queued';
 position=0;
 waitReason:string|null=null;
 todos:NativeTodo[]=[];
 /** Text streamed since the last complete message, and the last complete message. */
 pending='';
 lastText='';
 /** The tools running right now by call id: several when one response's calls run at the same time. */
 readonly tools=new Map<string,string>();
 /** The names of the tools running right now by call id (the same calls as `tools`). */
 readonly toolKinds=new Map<string,string>();
 /** When the latest event of this agent arrived (ms): the live view shows how long ago its last activity was. */
 lastActivityAt:number|null=null;
 question:string|null=null;
 errorMessage:string|null=null;
 /** A line about what came with the request (the pictures received), shown above everything else. */
 notice='';
 /** The run's latest context compaction (or failed attempt), as one line: "🗜 컨텍스트 압축 · 142k→38k (−73%)". */
 compaction='';
 /** The run's latest model switch (native-failover.ts), as one line: "⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환", or a child's ladder ("🪜 haiku·low → effort high"). */
 failover='';
 /** The activity log, oldest first: the newest `keptSteps` steps; `dropped` counts the older ones. `startedAt`: when the run started (ms). */
 readonly steps:ActivityStep[]=[];
 dropped=0;
 startedAt:number|null=null;
 /** The model, effort, turns and tokens of this run as its events tell (native-run-status.ts). */
 readonly status:RunStatus=newRunStatus();
 /** Tool calls so far (the todo list's updates left out). */
 toolCalls=0;
 /** The run works in 전체 권한 (its run.started or a call it let through without a card says so): its live view says "⚠ 전체 권한". */
 fullAccess=false;
 /** Questions this run asked without waiting that still wait for an answer, and its background jobs still running (native-async.ts). */
 readonly asks=new Set<string>();
 readonly jobs=new Set<string>();
 readonly detachedJobs=new Set<string>();
 #groups=0;
 constructor(readonly runId:string,readonly role:NativeRole){}
 #push(step:ActivityStep){
  this.steps.push(step);
  if(this.steps.length>keptSteps){this.steps.shift();this.dropped++;}
 }
 /** Ends the reasoning being streamed: a tool call or a message follows it. */
 #closeThinking(){const last=this.steps.at(-1);if(last?.kind==='think')last.open=false;}
 #log(event:NativeEvent){
  const payload=event.payload,last=this.steps.at(-1);
  switch(event.type){
   case 'message.thinking':{
    const text=typeof payload.text==='string'?payload.text:'';
    const step=last?.kind==='think'&&last.open?last:{kind:'think' as const,text:'',hidden:false,open:true};
    if(step!==last)this.#push(step);
    step.text=(step.text+text).slice(-keptThinking);
    if(payload.redacted===true&&!step.text.trim())step.hidden=true;
    if(payload.final===true)step.open=false;
    break;
   }
   case 'message.final':{
    this.#closeThinking();
    const text=typeof payload.text==='string'?payload.text.trim():'';
    if(text)this.#push({kind:'say',text:text.slice(0,600)});
    break;
   }
   case 'tool.start':{
    const name=typeof payload.name==='string'?payload.name:'tool';
    // The todo list is shown whole above the log, not as a step.
    if(name==='todo_write'&&payload.source!=='antigravity-cli')break;
    this.#closeThinking();
    this.toolCalls++;
    // A call that starts while the previous one of its turn still runs ran beside it.
    const parallel=last?.kind==='tool'&&this.steps.some(step=>step.kind==='tool'&&step.group===last.group&&step.state==='running');
    this.#push({kind:'tool',id:typeof payload.toolCallId==='string'?payload.toolCallId:'seq-'+event.seq,name,input:payload.input,...payload.source==='antigravity-cli'?{source:'antigravity-cli'}:{},group:parallel?last.group:++this.#groups,startedAt:eventTime(event),state:'running'});
    break;
   }
   case 'tool.result':{
    const id=typeof payload.toolCallId==='string'?payload.toolCallId:null;
    const step=this.steps.find((item):item is ActivityStep&{kind:'tool'}=>item.kind==='tool'&&item.state==='running'&&(id===null||item.id===id));
    if(!step)break;
    step.state=payload.isError===true?'failed':'done';
    step.durationMs=typeof payload.durationMs==='number'?payload.durationMs:Math.max(0,eventTime(event)-step.startedAt);
    step.outcome=step.source==='antigravity-cli'&&typeof payload.summary==='string'?oneLine(payload.summary):toolOutcome(step.name,payload.summary,payload.isError===true,payload.exitCode);
    break;
   }
   case 'run.job':
    // A foreground command moved to the background when a message arrived (native-async.ts): said where the run is now.
    if(payload.handedOff===true&&payload.state==='running'&&typeof payload.jobId==='string')this.#push({kind:'note',text:handoffNotice(typeof payload.label==='string'?payload.label:'명령',payload.jobId)});
    break;
   case 'run.finished':this.#closeThinking();break;
   default:break;
  }
 }
 get terminal(){return !['queued','running'].includes(this.state);}
 /** "질문 대기 1 · 백그라운드 작업 2" while any wait or run; '' otherwise. */
 get asyncLine():string{return [this.asks.size?'❓ 질문 대기 '+this.asks.size:'',(this.terminal?this.detachedJobs:this.jobs).size?'⏳ 백그라운드 작업 '+(this.terminal?this.detachedJobs:this.jobs).size:''].filter(Boolean).join(' · ');}
 apply(event:NativeEvent){
  const payload=event.payload;
  const text=typeof payload.text==='string'?payload.text:'';
  this.#log(event);
  applyRunStatus(this.status,event);
  this.lastActivityAt=Date.now();
  switch(event.type){
   case 'run.queued':this.position=typeof payload.position==='number'?payload.position:0;this.waitReason=typeof payload.waitReason==='string'?clip(oneLine(payload.waitReason),200):null;break;
   case 'run.started':this.state='running';this.waitReason=null;this.startedAt??=eventTime(event);if(payload.permissionMode==='full')this.fullAccess=true;break;
   case 'run.mode':this.fullAccess=payload.permissionMode==='full';break;
   case 'message.delta':this.pending+=text;break;
   case 'message.final':this.lastText=text;this.pending='';break;
   // Posted as a message of its own (interim replies): not repeated in the live view.
   case 'message.interim':this.pending='';break;
   case 'tool.start':{
    const name=typeof payload.name==='string'?payload.name:'tool';
    if(name==='todo_write'&&payload.source!=='antigravity-cli'){const list=NativeTodoList.safeParse(payload.input);if(list.success)this.todos=list.data.todos;}
    const key=typeof payload.toolCallId==='string'?payload.toolCallId:'seq-'+event.seq;
    this.tools.set(key,payload.source==='antigravity-cli'?name+' (Antigravity CLI)'+(typeof payload.input==='string'&&payload.input?' · '+clip(oneLine(payload.input),90):''):toolLine(name,payload.input));
    this.toolKinds.set(key,name);
    break;
   }
   case 'tool.result':{
    if(payload.name==='todo_write'&&!payload.isError&&Array.isArray(payload.todos))this.todos=payload.todos.flatMap(raw=>{const todo=NativeTodo.safeParse(raw);return todo.success?[todo.data]:[];});
    if(payload.permissionMode==='full')this.fullAccess=true;
    if(typeof payload.toolCallId==='string'&&this.tools.has(payload.toolCallId)){this.tools.delete(payload.toolCallId);this.toolKinds.delete(payload.toolCallId);}
    // A result without a known id ends the oldest step, so nothing stays shown as running.
    else{const first=this.tools.keys().next();if(!first.done){this.tools.delete(first.value);this.toolKinds.delete(first.value);}}
    break;
   }
   case 'run.failover':if(text)this.failover=clip(oneLine(text),200);break;
   // A child's model ladder after a failed attempt (agent.modelEscalation): "🪜 haiku·low → effort high → sonnet·medium".
   case 'run.retry':if(typeof payload.ladder==='string'&&payload.ladder.includes('→'))this.failover=ladderIcon+' '+clip(oneLine(payload.ladder),200);break;
   case 'run.question':{
    const id=typeof payload.askId==='string'?payload.askId:'';
    if(id&&payload.state==='asked')this.asks.add(id);else if(id&&(payload.state==='answered'||payload.state==='closed'))this.asks.delete(id);
    break;
   }
   case 'run.job':{
    const id=typeof payload.jobId==='string'?payload.jobId:'';
    if(id&&payload.detached===true&&payload.state==='running')this.detachedJobs.add(id);else if(id&&payload.state!=='running')this.detachedJobs.delete(id);
    if(id&&payload.state==='running')this.jobs.add(id);else if(id)this.jobs.delete(id);
    break;
   }
   case 'run.compacted':case 'run.compaction_failed':{
    const entry=compactionEntry(event.type,payload,event.at);
    if(entry)this.compaction=entry.kind==='done'?compactionLiveLine(entry.record):clip(oneLine(compactionFailureNotice(entry.failure)),200);
    break;
   }
   case 'run.finished':{
    const state=payload.state;
    this.state=typeof state==='string'&&['succeeded','failed','cancelled','interrupted'].includes(state)?state as NativeRunState:'failed';
    this.tools.clear();this.toolKinds.clear();this.pending='';
    this.question=typeof payload.question==='string'?payload.question:null;
    this.errorMessage=typeof payload.errorMessage==='string'?payload.errorMessage:null;
    break;
   }
   default:break;
  }
 }
 /** What it does right now: one tool, or how many run at the same time and which. */
 get tool():string|null{
  const lines=[...this.tools.values()];
  if(!lines.length)return null;
  return lines.length===1?lines[0]!:activityIcons.parallel+' 동시에 '+lines.length+'개 실행 · '+lines.map(line=>line.split(' · ')[0]).join(', ');
 }
 /** The text being written right now, or the last complete message. */
 get text(){return this.pending||this.lastText;}
}

/** Text written mid-run that is long enough to read as a message of its own: this many characters, or several lines with Markdown structure. */
export const interimMinLength=200;
const interimStructure=/^[ \t]{0,3}(#{1,6}\s|[-*+]\s|\d{1,3}[.)]\s|>|\|.*\||`{3,}|~{3,})/m;
/** Whether assistant text written while the run keeps working is a reply worth its own message, not one line of narration ("Checking the children."). */
export function isInterimReply(text:string){
 const value=text.trim();
 return value.length>=interimMinLength||value.includes('\n')&&interimStructure.test(value);
}
/**
 * A reply the agent wrote while its run goes on: `text` is the whole assistant text of that turn, `steers` the owner messages it
 * answers (the messages steered in before the model read them; null for one steered in elsewhere, such as the web).
 */
export interface InterimReply {text:string;steers:(string|null)[];
 /** Written before tools in the same reply (a `message.interim` event): shown unless the owner switched channel messages off. */
 interim?:boolean;
 /** The text of the newest message merged into this one (the run's final answer is compared with it). */
 last?:string}
/** How long interim messages that follow each other are held to go as one message (a test sets it to 0). */
export const interimBatch={ms:2000,maxChars:1800};
/** Holds interim messages for `interimBatch.ms` after the last one and sends those that came in that time as one; `flush` sends what is held. */
export class InterimBatcher {
 #held:InterimReply|null=null;
 #timer:NodeJS.Timeout|undefined;
 constructor(readonly send:(reply:InterimReply)=>void){}
 add(reply:InterimReply){
  const held=this.#held;
  this.#held=held?{text:held.text.trimEnd()+'\n\n'+reply.text.trimStart(),steers:[...held.steers,...reply.steers],last:reply.last??reply.text,...held.interim&&reply.interim?{interim:true}:{}}:reply;
  clearTimeout(this.#timer);this.#timer=undefined;
  if(interimBatch.ms<=0||this.#held.text.length>=interimBatch.maxChars){this.flush();return;}
  this.#timer=setTimeout(()=>this.flush(),interimBatch.ms);
  this.#timer.unref?.();
 }
 flush(){
  clearTimeout(this.#timer);this.#timer=undefined;
  const held=this.#held;this.#held=null;
  if(held)this.send(held);
 }
}
/**
 * Picks the intermediate replies out of a run's events, as the web shows them: assistant text that is followed by more work (a tool,
 * another turn) rather than by the end of the run, whose text is the final answer. Such a text is a reply when it is the first text the
 * agent wrote after a message was steered into the run, or when it is substantial (isInterimReply); short narration is left to the
 * live view. `steerRef` reads the owner message a `run.steered` event came from (its idempotency key), or null.
 */
export class InterimReplies {
 #candidate:InterimReply|null=null;
 /** Steered messages the next text answers, and those that arrived while a turn was already being written (the turn after it answers them). */
 #armed:(string|null)[]=[];
 #late:(string|null)[]=[];
 #streaming=false;
 constructor(readonly steerRef:(key:unknown)=>string|null=()=>null){}
 /** Feeds one event of the run; returns the reply that is now known to be intermediate (the run went on after it), or null. */
 feed(event:NativeEvent):InterimReply|null{
  switch(event.type){
   case 'run.steered':(this.#streaming?this.#late:this.#armed).push(this.steerRef(event.payload.key));return null;
   case 'message.delta':case 'message.thinking':{const out=this.#confirm();this.#streaming=true;return out;}
   // Written before tools in the same reply: known to be an interim message at once.
   case 'message.interim':{
    const out=this.#confirm(),text=typeof event.payload.text==='string'?event.payload.text:'';
    this.#streaming=false;
    const steers=this.#armed.splice(0);
    this.#armed.push(...this.#late.splice(0));
    return text.trim()?{text,steers,interim:true}:out;
   }
   case 'message.final':{
    const out=this.#confirm(),text=typeof event.payload.text==='string'?event.payload.text:'';
    if(text.trim())this.#candidate={text,steers:this.#armed.splice(0)};
    this.#turnEnded();
    return out;
   }
   case 'tool.start':{const out=this.#confirm();this.#turnEnded();return out;}
   // The last text of a run is its final answer, posted as such.
   case 'run.finished':this.#candidate=null;return null;
   default:return null;
  }
 }
 #turnEnded(){this.#streaming=false;this.#armed.push(...this.#late.splice(0));}
 #confirm(){
  const candidate=this.#candidate;
  this.#candidate=null;
  return candidate&&(candidate.steers.length||isInterimReply(candidate.text))?candidate:null;
 }
}

function toolLine(name:string,input:unknown){
 const args=typeof input==='object'&&input!==null?input as Record<string,unknown>:{};
 const field=(key:string)=>typeof args[key]==='string'?oneLine(args[key] as string):'';
 const detail=name==='exec'?field('command'):['read_file','write_file','edit_file','list_dir','read_document','read_pdf'].includes(name)?field('path'):name==='browser'?[field('action'),field('url')].filter(Boolean).join(' '):name==='spawn_agent'?(field('task')?taskTitle(String(args.task)):''):'';
 return (toolIcons[name]??'🔧')+' '+(toolNames[name]??name)+(detail?' · '+clip(detail,90):'');
}

/** The todo list with an icon per item and a count per kind in its header, e.g. "📋 할 일 2/5 · ✅ 2 · 🔥 1 · ⏳ 2". */
export function renderTodos(todos:readonly NativeTodo[],state:NativeRunState){
 if(!todos.length)return '';
 const stopped=state==='failed'?'failed' as const:['cancelled','interrupted'].includes(state)?'frozen' as const:null;
 const kinds=todos.map(todo=>todo.status==='completed'?'completed' as const:stopped??todo.status);
 const done=kinds.filter(kind=>kind==='completed').length;
 const counts=(['completed','in_progress','pending','failed','frozen'] as const).flatMap(kind=>{const count=kinds.filter(item=>item===kind).length;return count?[todoIcons[kind]+' '+count]:[];});
 const lines=todos.map((todo,index)=>{
  const kind=kinds[index]!,text=plain(clip(oneLine(todo.content),70));
  return todoIcons[kind]+' '+(kind==='in_progress'?'**'+text+'**':kind==='completed'?'~~'+text+'~~':text);
 });
 return '**'+activityIcons.todo+' 할 일** '+done+'/'+todos.length+' · '+counts.join(' · ')+'\n'+lines.join('\n');
}

/** The end of a long text that fits `max` UTF-16 units, with a fence closed when the cut left one open. */
export function tail(value:string,max:number){
 if(max<=4)return '';
 let text=value;
 if(value.length>max){
  const points=Array.from(value);
  let kept=0,start=points.length;
  while(start>0&&kept+points[start-1]!.length<=max-5){start--;kept+=points[start]!.length;}
  text='…'+points.slice(start).join('');
 }
 if(((text.match(/^[ \t]{0,3}```/gm)??[]).length)%2===1)text+='\n```';
 return text;
}

export function stateLine(fold:RunFold){
 if(fold.state==='queued')return stateIcons.queued+' '+(fold.waitReason?'대기 중 · '+plain(fold.waitReason):fold.position>0?'대기 중 ('+fold.position+'번째)':'시작하는 중');
 if(fold.state==='running')return (fold.tool?clip(plain(fold.tool),110):fold.pending?activityIcons.writing+' 답변 작성 중':activityIcons.thinking+' 생각하는 중')+'…';
 return stateIcons[fold.state]+' '+stateNames[fold.state];
}

/** `title`: the short title of the child's task (its sub-session title), shown in place of its role. */
export interface ChildLink {fold:RunFold;index:number;threadId:string|null;title?:string}
/**
 * A child as one line of its parent's view. With a thread, the mention renders the thread's name, which already carries the title,
 * so only the state follows it; without one (a DM) the line names the child itself. The title is never repeated and a role name is no title.
 */
/** Finished children (done, failed, cancelled, interrupted) leave the parent's view: only the ones still queued or working are listed. */
export const activeChildren=(children:readonly ChildLink[])=>children.filter(child=>child.fold.state==='queued'||child.fold.state==='running');
export function childLine(child:ChildLink){
 const state=stateIcons[child.fold.state]+' '+stateNames[child.fold.state];
 // Model, effort, turns and tokens as the main run's status line words them (runSummaryLine); a long one goes on a second line.
 const model=plain(runSummaryLine(child.fold.status,{stats:false})),stats=plain(runSummaryLine(child.fold.status,{model:false}));
 const wide=model.length+stats.length>60,shown=wide?model:[model,stats].filter(Boolean).join(' · ');
 // A child that climbed its model ladder shows the climb under its line.
 const ladder=child.fold.failover.startsWith(ladderIcon)?plain(child.fold.failover):'',tail=[wide&&stats?'\n-# '+stats:'',ladder?'\n-# '+ladder:''].join('');
 if(child.threadId)return activityIcons.thread+' <#'+child.threadId+'>'+(shown?' · '+shown:'')+' · '+state+tail;
 const title=child.title?plain(clip(oneLine(child.title),60)):'';
 return activityIcons.thread+' #'+child.index+' '+(title&&title!==subAgentName?title:roleNames[child.fold.role])+(shown?' · '+shown:'')+' · '+state+tail;
}

/** Words for a finished child in its thread's name; a running one is "⚡ 하위 에이전트". */
const threadStates:Record<NativeRunState,string>={queued:subAgentName,running:subAgentName,succeeded:'완료',failed:'실패',cancelled:'취소',interrupted:'중단'};
/** A child's thread name: its state and short title, e.g. "⚡ 하위 에이전트 · 로그인 버그 수정", "✅ 완료 · 로그인 버그 수정". At most 100 characters (Discord's limit). */
export function threadName(state:NativeRunState,title:string){
 const text=oneLine(title),named=text&&text!==subAgentName?' · '+text:'';
 return clip(stateIcons[state==='queued'?'running':state]+' '+threadStates[state]+named,100);
}

/** What a live view needs beyond the fold: the time now (for the elapsed time of running steps) and a child's title by its run id (wait_agent). */
export interface LiveOptions {now?:number;childTitle?:(runId:string)=>string|undefined;/** Quota and turn limit for the status line under the view (native-run-status.ts); without them that line shows what the events tell. */context?:RunStatusContext}
/** The status line of a run (model · effort · turns · quota) as a subtext line, or ''. */
export function statusSubtext(fold:RunFold,context:RunStatusContext={},now=Date.now()){
 const line=withoutAccountEmail(runStatusLine(fold.status,{...context,now}));
 const summary=fold.terminal?modelBreakdown(fold.status):'';
 return (line||summary)?'-# '+plain(clip(line+(summary||(!fold.failover&&fold.status.change?' · '+fold.status.change:'')),200)):'';
}
/** Steps the activity log shows at most; older ones are counted in one line. */
export const activitySteps=6;
/** Shares of a live view: the todo list comes first, then the activity log, then the children; the reply being written gets the rest. */
const liveBudget={todos:700,activity:900,children:400,body:1500} as const;
const code=(value:string)=>'`'+value.replace(/`/g,'ˋ')+'`';
/** Tools whose key argument is a command, a path, a URL or a query (shown as code), and those whose result is file or note content (not repeated). */
const codeArgs=new Set(['exec','read_file','write_file','edit_file','list_dir','browser','memory_search','vault_read']);
const quietResults=new Set(['read_file','list_dir','vault_read','memory_search']);

/** A tool call as one log line: "💻 `npm test` · 12s…" while it runs, "✅ 💻 `npm test` · 41s · exit 0" once done, ❌ when it failed. */
export function toolActivity(step:ActivityStep&{kind:'tool'},now:number,options:LiveOptions={}):string{
 const brief=toolBrief(step.name,step.input,{taskTitle:task=>taskTitle(task),...options.childTitle?{childTitle:options.childTitle}:{},max:100});
 const arg=brief.arg?(codeArgs.has(step.name)?code(brief.arg):plain(brief.arg)):'';
 const label=step.source==='antigravity-cli'?'🔧 '+plain(step.name)+' (Antigravity CLI)'+(typeof step.input==='string'&&step.input?' · '+plain(clip(oneLine(step.input),100)):''):brief.icon+' '+(step.name==='exec'&&arg?arg:brief.name+(arg?' · '+arg:''));
 if(step.state==='running')return label+' · '+shortDuration(Math.max(0,now-step.startedAt))+'…';
 const outcome=step.outcome&&(step.state==='failed'||step.source==='antigravity-cli'||!quietResults.has(step.name))?' · '+plain(clip(step.outcome,80)):'';
 return (step.state==='failed'?'❌ ':'✅ ')+label+(step.durationMs!=null?' · '+shortDuration(step.durationMs):'')+outcome;
}
/** A reasoning as one small italic line: its last sentences (the newest one longer), or that it was kept hidden. */
function thinkingLine(step:ActivityStep&{kind:'think'},latest:boolean){
 if(step.hidden)return '-# '+activityIcons.thinking+' '+thinkingHidden;
 const text=thinkingTail(step.text,latest?200:100);
 return text?'-# '+activityIcons.thinking+' *'+plain(text)+'*':'';
}
/**
 * The rolling activity log: the newest `activitySteps` steps within `budget` characters (fewer when they do not fit), calls that ran
 * at the same time under one line, and the older steps counted in a line of their own ("… 이전 단계 23개").
 */
export function renderActivity(fold:RunFold,budget:number,options:LiveOptions={}):string{
 const now=options.now??Date.now();
 const steps=fold.steps.filter(step=>step.kind!=='think'||step.hidden||step.text.trim());
 const render=(window:number)=>{
  const shown=steps.slice(steps.length-window),older=fold.dropped+steps.length-shown.length,lines:string[]=[];
  if(older>0)lines.push('-# … 이전 단계 '+older+'개');
  let lastThink=-1;
  shown.forEach((step,index)=>{if(step.kind==='think')lastThink=index;});
  shown.forEach((step,index)=>{
   if(step.kind==='say')lines.push(activityIcons.say+' '+plain(clip(oneLine(step.text),index===shown.length-1?200:120)));
   else if(step.kind==='think')lines.push(thinkingLine(step,index===lastThink));
   else if(step.kind==='note')lines.push('-# '+plain(clip(oneLine(step.text),200)));
   else{
    const group=steps.filter((item):item is ActivityStep&{kind:'tool'}=>item.kind==='tool'&&item.group===step.group);
    if(group.length<2){lines.push(toolActivity(step,now,options));return;}
    const before=shown[index-1];
    if(before?.kind!=='tool'||before.group!==step.group){
     const count=(state:string)=>group.filter(item=>item.state===state).length;
     lines.push(activityIcons.parallel+' 동시에 '+group.length+'개'+[['done','✅'],['failed','❌'],['running','⏳']].map(([state,icon])=>count(state!)?' · '+icon+' '+count(state!):'').join(''));
    }
    lines.push('↳ '+toolActivity(step,now,options));
   }
  });
  return lines.filter(Boolean).join('\n');
 };
 for(let window=Math.min(activitySteps,steps.length);window>0;window--){const text=render(window);if(text.length<=budget)return text;}
 return '';
}

/** A section cut to `max` characters by whole lines; `keep` lines at its top always stay, and a last line says how many were left out. */
function fitLines(text:string,max:number,more:(count:number)=>string,keep=0,drop?:(line:string)=>boolean){
 if(text.length<=max)return text;
 const lines=text.split('\n'),fixed=lines.slice(0,keep),rest=lines.slice(keep);
 let left=0;
 const size=()=>[...fixed,...rest,more(left)].join('\n').length;
 // Lines `drop` names go first (the todo items already done), then lines from the end.
 for(let index=0;drop&&index<rest.length&&size()>max;)if(drop(rest[index]!)){rest.splice(index,1);left++;}else index++;
 while(rest.length&&size()>max){rest.pop();left++;}
 return [...fixed,...rest,more(left)].join('\n').slice(0,max);
}
/** How long ago, for the status line: "방금", "12초 전", "3분 전". */
export function agoText(ms:number){
 const seconds=Math.max(0,Math.round(ms/1000));
 return seconds<3?'방금':seconds<60?seconds+'초 전':Math.floor(seconds/60)+'분 전';
}
/**
 * The status line of a running agent: that it is working, what it does right now (writing the answer, using a tool, waiting for its
 * children, thinking), how long it has run and how long ago it last did anything, so a quiet but healthy run is told from a stuck one.
 * `waiting`: the children still working, named when the agent waits for them.
 */
/** Said in the live view of a run in 전체 권한 (calls are approved without asking). */
export const fullAccessMark='⚠ 전체 권한';
export function liveState(fold:RunFold,now:number,waiting=0){
 if(fold.state!=='running')return stateLine(fold);
 const kinds=[...fold.toolKinds.values()];
 const doing=fold.pending?activityIcons.writing+' 응답 작성 중'
  :kinds.length>1?activityIcons.parallel+' 도구 '+kinds.length+'개 동시 실행 중'
  :kinds.length===1?kinds[0]==='wait_agent'&&waiting>0?'⏳ 하위 에이전트 '+waiting+'개 대기 중':'🔧 도구 실행 중('+(toolNames[kinds[0]!]??kinds[0])+')'
  :activityIcons.thinking+' 생각 중';
 return '⚡ 진행 중 · '+(fold.fullAccess?fullAccessMark+' · ':'')+doing+(fold.startedAt!==null?' · 경과 '+shortDuration(Math.max(0,now-fold.startedAt)):'')+(fold.lastActivityAt!==null?' · 마지막 활동 '+agoText(now-fold.lastActivityAt):'')+(fold.toolCalls?' · 도구 '+fold.toolCalls+'회':'')+(fold.asyncLine?' · '+fold.asyncLine:'');
}

/**
 * The live view of a running agent: its todo list, the rolling activity log (what it says, thinks and runs), its children, the tail of
 * the reply it writes and a subtext line with what it does now. Within Discord's limit, in that order of priority.
 */
export function renderLive(fold:RunFold,children:readonly ChildLink[]=[],options:LiveOptions={}){
 const now=options.now??Date.now();
 const head=[fold.notice,fold.compaction&&'-# '+plain(fold.compaction),fold.failover&&'-# '+plain(withoutAccountEmail(fold.failover)),fitLines(renderTodos(fold.todos,fold.state),liveBudget.todos,left=>'… '+left+'개 더',1,line=>line.startsWith(todoIcons.completed))].filter(Boolean).join('\n\n');
 const kids=fitLines(activeChildren(children).map(childLine).join('\n'),liveBudget.children,left=>activityIcons.thread+' … 하위 에이전트 '+left+'개 더');
 const foot=['-# '+liveState(fold,now,activeChildren(children).length),statusSubtext(fold,options.context,now)].filter(Boolean).join('\n');
 const room=liveLimit-[head,kids,foot].filter(Boolean).reduce((sum,part)=>sum+part.length+2,0);
 const pending=fold.pending.trim();
 const activity=renderActivity(fold,Math.min(liveBudget.activity,room-(pending?Math.min(400,pending.length+4):0)),{...options,now});
 const body=tail(pending,Math.min(liveBudget.body,room-(activity?activity.length+2:0)-2));
 return [head,activity,kids,body,foot].filter(Boolean).join('\n\n');
}

/** The header of a finished agent's message: its todo list and children, before the answer itself. */
export function renderHead(fold:RunFold,children:readonly ChildLink[]=[]){
 return [fold.terminal&&activeChildren(children).length?'⚡ 분리 실행 중 · 하위 '+activeChildren(children).length+'개':'',fold.terminal&&fold.jobs.size?fold.asyncLine:'',fold.notice,fold.compaction&&'-# '+plain(fold.compaction),fold.failover&&'-# '+plain(withoutAccountEmail(fold.failover)),renderTodos(fold.todos,fold.state),activeChildren(children).map(childLine).join('\n')].filter(Boolean).join('\n\n');
}

export const suppressNotifications=4096;

export interface DiscordPoster {
 /** Posts a message and returns its id. */
 send(channelId:string,body:Record<string,unknown>,signal?:AbortSignal):Promise<string>;
 edit(channelId:string,messageId:string,body:Record<string,unknown>,signal?:AbortSignal):Promise<void>;
}

/**
 * Requests for one Discord channel, one after another with a gap, so live edits stay inside Discord's per-channel rate limit.
 * Runs in the same channel share a lane.
 */
export class Lane {
 #normal:(()=>Promise<void>)[]=[];
 #final:(()=>Promise<void>)[]=[];
 #pending=new Set<Promise<unknown>>();
 #running=false;
 #last=0;
 constructor(readonly gapMs:number,readonly signal:AbortSignal,readonly onIdle?:()=>void,readonly deadlineMs=17_000){}
 run<T>(task:(signal:AbortSignal)=>Promise<T>,priority:'normal'|'final'='normal'):Promise<T>{
  const next=new Promise<T>((resolve,reject)=>{
   (priority==='final'?this.#final:this.#normal).push(async()=>{
    try{resolve(await channelDeadline(this.deadlineMs,this.signal,task));}catch(error){reject(error);}
   });
  });
  this.#pending.add(next);
  const settled=()=>{this.#pending.delete(next);};
  void next.then(settled,settled);
  if(!this.#running){this.#running=true;void this.#drain();}
  return next;
 }
 async #drain(){
  while(this.#final.length||this.#normal.length){
   const wait=this.#last+this.gapMs-Date.now();
   if(wait>0&&!this.signal.aborted)await delay(wait,undefined,{signal:this.signal}).catch(()=>undefined);
   const task=this.#final.shift()??this.#normal.shift()!;
   await task();this.#last=Date.now();
  }
  this.#running=false;
  this.onIdle?.();
 }
 get busy(){return this.#pending.size>0;}
 /** Settles when everything queued so far has been sent or dropped. */
 async idle(){await Promise.allSettled([...this.#pending]);}
}

/** A message whose content follows the newest view: intermediate views are skipped when Discord is slower than the run. */
export class LiveMessage {
 id:string|null=null;
 failed=false;
 #shown='';
 #desired='';
 #scheduled=false;
 constructor(readonly poster:DiscordPoster,readonly lane:Lane,readonly channelId:string,readonly options:{redact:(value:string)=>string;report:(message:string)=>void;posted?:(id:string)=>void}){}
 set(content:string){
  const value=discordTables(this.options.redact(content)).trim()||'…';
  this.#desired=clipFenced(value,2000);
  // Compared when the request goes out, not here: an older view may still be on its way.
  if(this.#scheduled)return;
  this.#scheduled=true;
  void this.lane.run(async signal=>{
   this.#scheduled=false;
   const content=this.#desired;
   if(content===this.#shown||this.failed)return;
   if(this.id===null){
    this.id=await this.poster.send(this.channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications},signal);
    this.options.posted?.(this.id);
   }else await this.poster.edit(this.channelId,this.id,{content,allowed_mentions:{parse:[]}},signal);
   this.#shown=content;
  }).catch(error=>{
   this.#scheduled=false;
   if(this.lane.signal.aborted)return;
   // A message that was never created cannot be edited later; the final answer then goes out as a plain reply.
   if(this.id===null)this.failed=true;
   this.options.report(error instanceof Error?error.message:'Discord 메시지를 갱신하지 못했습니다.');
  });
 }
 /** Settles once the newest view has been sent (or failed). */
 async flush(){await this.lane.idle();if(this.#scheduled)await this.lane.idle();}
}
